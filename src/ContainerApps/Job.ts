import type { Job as SdkJob, JobConfiguration, JobScaleRule } from "@azure/arm-appcontainers";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import {
  azure,
  desiredTags,
  ensureRegistered,
  ignoreNotFound,
  isOwned,
  orUndefinedIfNotFound,
  physicalName,
  resolveLocation,
  userTags,
} from "../Arm.ts";
import { containerAppsClient } from "../Clients.ts";
import { armDiff } from "../internal/Diff.ts";
import { listOwned } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import type { ManagedIdentityProps } from "../Web/WebApp.ts";
import { identityFor } from "../Web/WebApp.ts";
import {
  type ContainerProps,
  type RegistryProps,
  SECRETS_TAG,
  type SecretsProps,
  containersBody,
  containersView,
  identityView,
  registriesView,
  secretNamesView,
  secretsBody,
  secretsDigest,
} from "./internal/Containers.ts";

/** How many replicas an execution runs. */
export interface JobParallelism {
  /** Replicas run at once per execution. @default 1 */
  parallelism?: number;
  /** Replicas that must succeed for the execution to succeed. @default 1 */
  replicaCompletionCount?: number;
}

/** A KEDA scaler that starts executions, e.g. `azure-queue` or `azure-servicebus`. */
export interface JobScaleRuleProps {
  /** Rule name. */
  name: string;
  /** KEDA scaler type, e.g. `"azure-queue"`, `"azure-servicebus"`. */
  type: string;
  /** Scaler metadata, e.g. `{ queueName: "jobs", queueLength: "1", accountName: "..." }`. */
  metadata: Record<string, string>;
  /** Scaler auth: trigger parameter → name of one of the job's `secrets`. */
  auth?: Record<string, string>;
  /** Managed identity the scaler authenticates with: its ARM ID, or `"system"`. */
  identity?: string;
}

export type JobTrigger =
  | ({ type: "Manual" } & JobParallelism)
  | ({
      type: "Schedule";
      /** Cron expression in UTC, e.g. `"0 3 * * *"`. */
      cronExpression: string;
    } & JobParallelism)
  | ({
      type: "Event";
      /** Executions started per polling interval at least / at most. @default 0 / 100 */
      minExecutions?: number;
      maxExecutions?: number;
      /** Seconds between scaler checks. @default 30 */
      pollingInterval?: number;
      rules: JobScaleRuleProps[];
    } & JobParallelism);

export interface JobProps {
  /** Resource group to create the job in. Changing it replaces the job. */
  resourceGroup: string;
  /** ARM ID of the Container Apps environment (`environment.environmentId`). Changing it replaces the job. */
  environmentId: string;
  /**
   * Name of the job: 2-32 lowercase letters, digits and `-`, starting with a
   * letter. Generated when omitted. Changing it replaces the job.
   */
  name?: string;
  /**
   * Location; must match the environment's. Changing it replaces the job.
   * @default the resource group's location
   */
  location?: string;
  /** What starts an execution: on demand, a cron schedule, or events. */
  trigger: JobTrigger;
  /** Seconds a replica may run before it is stopped. @default 1800 */
  replicaTimeout?: number;
  /** Retries of a failed replica. @default 0 */
  replicaRetryLimit?: number;
  /** Containers of the job. At least one. */
  containers: ContainerProps[];
  /** Secrets the containers' `env` and scale rules can reference. Names: lowercase letters, digits and `-`. */
  secrets?: SecretsProps;
  /** Private registries, as on a container app. */
  registries?: RegistryProps[];
  /** Managed identities of the job. */
  identity?: ManagedIdentityProps;
  /** Workload profile to run on. @default "Consumption" */
  workloadProfileName?: string;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface JobAttributes {
  /** Name of the job. */
  name: string;
  /** Name of the job (alias of `name`). */
  jobName: string;
  /** ARM ID of the job: use it as a role-assignment scope. */
  jobId: string;
  /** Resource group of the job. */
  resourceGroup: string;
  /** Location of the job. */
  location: string;
  /** Trigger type. */
  triggerType: string;
  /** Object ID of the system-assigned identity, if enabled. */
  principalId: string | undefined;
  /** User tags. */
  tags: Record<string, string>;
}

export interface Job extends Resource<"Azure.ContainerApps.Job", JobProps, JobAttributes, never, Providers> {}

/**
 * A Container Apps job (`Microsoft.App/jobs`): containers that run to
 * completion, started on demand, on a cron schedule, or by events (KEDA
 * scalers such as a storage queue or a Service Bus queue). Creating or
 * updating a job never starts an execution; a schedule or event does.
 *
 * ### Running Jobs
 * **Example:** Nightly job
 * ```typescript
 * const nightly = yield* Azure.ContainerApps.Job("nightly", {
 *   resourceGroup: group.resourceGroupName,
 *   environmentId: env.environmentId,
 *   trigger: { type: "Schedule", cronExpression: "0 3 * * *" },
 *   containers: [{ image: "myregistry.azurecr.io/report:1.0", cpu: 0.25, memory: "0.5Gi" }],
 * });
 * ```
 *
 * **Example:** One execution per Service Bus message
 * ```typescript
 * const worker = yield* Azure.ContainerApps.Job("worker", {
 *   resourceGroup: group.resourceGroupName,
 *   environmentId: env.environmentId,
 *   secrets: { "bus-connection": Redacted.make(connectionString) },
 *   trigger: {
 *     type: "Event",
 *     rules: [{
 *       name: "orders",
 *       type: "azure-servicebus",
 *       metadata: { queueName: "orders", messageCount: "1" },
 *       auth: { connection: "bus-connection" },
 *     }],
 *   },
 *   containers: [{ image: "myregistry.azurecr.io/worker:1.0" }],
 * });
 * ```
 *
 * @resource
 */
export const Job = Resource<Job>("Azure.ContainerApps.Job");

const jobName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 32, lowercase: true });

const getJob = (resourceGroup: string, name: string) =>
  Effect.flatMap(containerAppsClient, (client) =>
    orUndefinedIfNotFound(azure("jobs.get", () => client.jobs.get(resourceGroup, name))),
  );

const parallelism = (t: JobParallelism) => ({
  parallelism: t.parallelism ?? 1,
  replicaCompletionCount: t.replicaCompletionCount ?? 1,
});

const rulesBody = (rules: JobScaleRuleProps[]): JobScaleRule[] =>
  rules.map((r) => ({
    name: r.name,
    type: r.type,
    metadata: r.metadata,
    auth: Object.entries(r.auth ?? {}).map(([triggerParameter, secretRef]) => ({ triggerParameter, secretRef })),
    ...(r.identity ? { identity: r.identity } : {}),
  }));

const triggerBody = (trigger: JobTrigger): Pick<
  JobConfiguration,
  "triggerType" | "manualTriggerConfig" | "scheduleTriggerConfig" | "eventTriggerConfig"
> => {
  switch (trigger.type) {
    case "Manual":
      return { triggerType: "Manual", manualTriggerConfig: parallelism(trigger) };
    case "Schedule":
      return {
        triggerType: "Schedule",
        scheduleTriggerConfig: { cronExpression: trigger.cronExpression, ...parallelism(trigger) },
      };
    case "Event":
      return {
        triggerType: "Event",
        eventTriggerConfig: {
          ...parallelism(trigger),
          scale: {
            minExecutions: trigger.minExecutions ?? 0,
            maxExecutions: trigger.maxExecutions ?? 100,
            pollingInterval: trigger.pollingInterval ?? 30,
            rules: rulesBody(trigger.rules),
          },
        },
      };
  }
};

const desiredBody = (news: JobProps, location: string, tags: Record<string, string>): SdkJob => ({
  location,
  tags,
  environmentId: news.environmentId,
  workloadProfileName: news.workloadProfileName ?? "Consumption",
  identity: identityFor(news.identity),
  configuration: {
    ...triggerBody(news.trigger),
    replicaTimeout: news.replicaTimeout ?? 1800,
    replicaRetryLimit: news.replicaRetryLimit ?? 0,
    secrets: secretsBody(news.secrets),
    registries: news.registries,
  },
  template: { containers: containersBody(news.containers) },
});

/** The parts of a job Alchemy manages, normalized (secret values excluded: the digest tag covers them). */
const managedView = (job: SdkJob) => {
  const lower = (s: string | undefined) => s?.toLowerCase();
  const config = job.configuration;
  const type = lower(config?.triggerType) ?? "";
  const trig =
    type === "manual"
      ? config?.manualTriggerConfig
      : type === "schedule"
        ? config?.scheduleTriggerConfig
        : config?.eventTriggerConfig;
  const scale = config?.eventTriggerConfig?.scale;
  return JSON.stringify({
    environmentId: lower(job.environmentId),
    workloadProfileName: lower(job.workloadProfileName ?? "Consumption"),
    identity: identityView(job.identity),
    trigger: {
      type,
      parallelism: trig?.parallelism ?? 1,
      completions: trig?.replicaCompletionCount ?? 1,
      cron: type === "schedule" ? (config?.scheduleTriggerConfig?.cronExpression ?? "").trim() : null,
      scale:
        type === "event"
          ? {
              min: scale?.minExecutions ?? 0,
              max: scale?.maxExecutions ?? 100,
              polling: scale?.pollingInterval ?? 30,
              rules: (scale?.rules ?? [])
                .map((r) => ({
                  name: r.name,
                  type: r.type,
                  metadata: Object.entries((r.metadata ?? {}) as Record<string, unknown>)
                    .map(([k, v]) => [k, String(v)])
                    .sort(),
                  auth: (r.auth ?? []).map((a) => [a.triggerParameter, a.secretRef]).sort(),
                  identity: lower(r.identity) ?? null,
                }))
                .sort((a, b) => String(a.name).localeCompare(String(b.name))),
            }
          : null,
    },
    replicaTimeout: config?.replicaTimeout,
    replicaRetryLimit: config?.replicaRetryLimit ?? 0,
    secrets: secretNamesView(config?.secrets),
    registries: registriesView(config?.registries),
    containers: containersView(job.template?.containers),
    tags: Object.entries(job.tags ?? {}).sort(),
  });
};

const toAttrs = (resourceGroup: string, name: string, job: SdkJob): JobAttributes => ({
  name,
  jobName: name,
  jobId: job.id!,
  resourceGroup,
  location: job.location,
  triggerType: String(job.configuration?.triggerType ?? ""),
  principalId: job.identity?.principalId,
  tags: userTags(job.tags),
});

export const JobProvider = () =>
  Provider.succeed(Job, {
    stables: ["name", "jobName", "jobId", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, ["environmentId"]);
    }),

    list: () =>
      listOwned("Microsoft.App/jobs", (r) =>
        getJob(r.resourceGroup, r.name).pipe(Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o))),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* jobName(id, olds.name));
      const observed = yield* getJob(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, instanceId, news, output }) {
      yield* ensureRegistered("Microsoft.App");
      const client = yield* containerAppsClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* jobName(id, undefined));
      const tags = { ...(yield* desiredTags(id, news.tags)), [SECRETS_TAG]: secretsDigest(instanceId, news.secrets) };

      const observed = yield* getJob(resourceGroup, name);
      const location = yield* resolveLocation(resourceGroup, news.location, observed?.location ?? output?.location);
      const body = desiredBody(news, location, tags);
      if (observed !== undefined && managedView(observed) === managedView(body)) {
        return toAttrs(resourceGroup, name, observed);
      }
      const job = yield* azure("jobs.createOrUpdate", () => client.jobs.createOrUpdate(resourceGroup, name, body));
      return toAttrs(resourceGroup, name, job);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* containerAppsClient;
      yield* ignoreNotFound(azure("jobs.delete", () => client.jobs.delete(output.resourceGroup, output.name)));
    }),
  });
