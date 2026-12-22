import type { ManagedEnvironment as SdkManagedEnvironment } from "@azure/arm-appcontainers";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import {
  azure,
  desiredTags,
  ensureRegistered,
  ignoreNotFound,
  isOwned,
  orUndefinedIfNotFound,
  physicalName,
  resolveLocation,
  tagsDiffer,
  userTags,
} from "../Arm.ts";
import { containerAppsClient } from "../Clients.ts";
import { armDiff } from "../internal/Diff.ts";
import { reveal } from "../internal/Redaction.ts";
import type { Providers } from "../Providers.ts";
import { listOwned } from "../internal/List.ts";

export interface ManagedEnvironmentProps {
  /** Resource group to create the environment in. Changing it replaces the environment. */
  resourceGroup: string;
  /** Name of the environment (2-60 letters, digits and `-`). Generated when omitted. Changing it replaces it. */
  name?: string;
  /**
   * Location of the environment. Changing it replaces the environment.
   * @default the resource group's location
   */
  location?: string;
  /**
   * Workload profiles. The serverless `Consumption` profile is always included.
   * @default [{ name: "Consumption", workloadProfileType: "Consumption" }]
   */
  workloadProfiles?: Array<{
    name: string;
    workloadProfileType: string;
    minimumCount?: number;
    maximumCount?: number;
  }>;
  /**
   * Send container logs to a Log Analytics workspace. Changing it updates
   * the environment in place.
   */
  logAnalytics?: {
    /** Workspace (customer) ID. */
    customerId: string;
    /** Workspace shared key. */
    sharedKey: Redacted.Redacted<string> | string;
  };
  /** Spread replicas across availability zones (needs a VNet). Changing it replaces the environment. @default false */
  zoneRedundant?: boolean;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface ManagedEnvironmentAttributes {
  /** Name of the environment. */
  name: string;
  /** ARM ID of the environment: pass it as a Container App's `environmentId`. */
  environmentId: string;
  /** Resource group of the environment. */
  resourceGroup: string;
  /** Location of the environment. */
  location: string;
  /** Default domain apps are served under, e.g. `<hash>.<region>.azurecontainerapps.io`. */
  defaultDomain: string;
  /** Static IP of the environment. */
  staticIp: string | undefined;
  /** User tags. */
  tags: Record<string, string>;
}

export interface ManagedEnvironment extends Resource<
  "Azure.ContainerApps.ManagedEnvironment",
  ManagedEnvironmentProps,
  ManagedEnvironmentAttributes,
  never,
  Providers
> {}

/**
 * A Container Apps environment (`Microsoft.App/managedEnvironments`): the
 * secure boundary, network and log destination shared by Container Apps.
 *
 * ### Creating an Environment
 * **Example:** Consumption-only environment
 * ```typescript
 * const env = yield* Azure.ContainerApps.ManagedEnvironment("env", {
 *   resourceGroup: group.resourceGroupName,
 * });
 * ```
 *
 * @resource
 */
export const ManagedEnvironment = Resource<ManagedEnvironment>("Azure.ContainerApps.ManagedEnvironment");

const environmentName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 60, lowercase: true });

const getEnvironment = (resourceGroup: string, name: string) =>
  Effect.flatMap(containerAppsClient, (client) =>
    orUndefinedIfNotFound(
      azure("managedEnvironments.get", () => client.managedEnvironments.get(resourceGroup, name)),
    ),
  );

const toAttrs = (resourceGroup: string, name: string, env: SdkManagedEnvironment): ManagedEnvironmentAttributes => ({
  name,
  environmentId: env.id!,
  resourceGroup,
  location: env.location,
  defaultDomain: env.defaultDomain ?? "",
  staticIp: env.staticIp,
  tags: userTags(env.tags),
});

const CONSUMPTION = { name: "Consumption", workloadProfileType: "Consumption" };

const desiredProfiles = (news: ManagedEnvironmentProps) => {
  const profiles = news.workloadProfiles ?? [];
  return profiles.some((p) => p.workloadProfileType === "Consumption") ? profiles : [CONSUMPTION, ...profiles];
};

const profilesKey = (profiles: ReadonlyArray<{ name: string; workloadProfileType: string; minimumCount?: number; maximumCount?: number }> | undefined) =>
  JSON.stringify(
    (profiles ?? [])
      .map((p) => [p.name.toLowerCase(), p.workloadProfileType, p.minimumCount ?? null, p.maximumCount ?? null])
      .sort(),
  );

export const ManagedEnvironmentProvider = () =>
  Provider.succeed(ManagedEnvironment, {
    stables: ["name", "environmentId", "resourceGroup", "location", "defaultDomain"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, ["zoneRedundant"]);
    }),

    list: () =>
      listOwned(
        "Microsoft.App/managedEnvironments",
        (r) =>
          getEnvironment(r.resourceGroup, r.name).pipe(
            Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o)),
          )
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* environmentName(id, olds.name));
      const observed = yield* getEnvironment(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, olds, output }) {
      yield* ensureRegistered("Microsoft.App");
      const client = yield* containerAppsClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* environmentName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const workloadProfiles = desiredProfiles(news);

      const observed = yield* getEnvironment(resourceGroup, name);
      const logsWanted = news.logAnalytics?.customerId;
      const logsObserved = observed?.appLogsConfiguration?.logAnalyticsConfiguration?.customerId;
      // The shared key is write-only: re-send it whenever the workspace or key prop changed.
      const keyChanged =
        news.logAnalytics !== undefined &&
        reveal(news.logAnalytics.sharedKey) !== (olds?.logAnalytics ? reveal(olds.logAnalytics.sharedKey) : undefined);
      const inSync =
        observed !== undefined &&
        !tagsDiffer(observed.tags, tags) &&
        profilesKey(observed.workloadProfiles) === profilesKey(workloadProfiles) &&
        logsWanted === logsObserved &&
        !keyChanged;
      if (inSync) return toAttrs(resourceGroup, name, observed);

      const location = yield* resolveLocation(resourceGroup, news.location, observed?.location ?? output?.location);
      const env = yield* azure("managedEnvironments.createOrUpdate", () =>
        client.managedEnvironments.createOrUpdate(resourceGroup, name, {
          location,
          tags,
          workloadProfiles,
          zoneRedundant: news.zoneRedundant ?? false,
          appLogsConfiguration: news.logAnalytics
            ? {
                destination: "log-analytics",
                logAnalyticsConfiguration: {
                  customerId: news.logAnalytics.customerId,
                  sharedKey: reveal(news.logAnalytics.sharedKey),
                },
              }
            : undefined,
        }),
      );
      return toAttrs(resourceGroup, name, env);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* containerAppsClient;
      yield* ignoreNotFound(
        azure("managedEnvironments.delete", () =>
          client.managedEnvironments.delete(output.resourceGroup, output.name),
        ),
      );
    }),
  });
