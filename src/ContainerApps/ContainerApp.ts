import type { ContainerApp as SdkContainerApp } from "@azure/arm-appcontainers";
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
  userTags,
} from "../Arm.ts";
import { containerAppsClient } from "../Clients.ts";
import { armDiff } from "../internal/Diff.ts";
import {
  type ContainerProps,
  type RegistryProps,
  SECRETS_TAG,
  containersBody,
  containersView,
  identityView,
  registriesView,
  secretNamesView,
  secretsBody,
  secretsDigest,
} from "./internal/Containers.ts";
import type { Providers } from "../Providers.ts";
import type { ManagedIdentityProps } from "../Web/WebApp.ts";
import { identityFor } from "../Web/WebApp.ts";
import { listOwned } from "../internal/List.ts";

export type { ContainerProps, RegistryProps } from "./internal/Containers.ts";

export interface ContainerAppProps {
  /** Resource group to create the app in. Changing it replaces the app. */
  resourceGroup: string;
  /** ARM ID of the Container Apps environment (`environment.environmentId`). Changing it replaces the app. */
  environmentId: string;
  /**
   * Name of the app: 2-32 lowercase letters, digits and `-`, starting with a
   * letter. Generated when omitted. Changing it replaces the app.
   */
  name?: string;
  /**
   * Location; must match the environment's. Changing it replaces the app.
   * @default the resource group's location
   */
  location?: string;
  /** Containers of the app. At least one. */
  containers: ContainerProps[];
  /** Expose the app over HTTP(S). Omit for a background worker. */
  ingress?: {
    /** Reachable from the internet (`true`) or only inside the environment. @default true */
    external?: boolean;
    /** Port the container listens on. */
    targetPort: number;
    /** @default "auto" */
    transport?: "auto" | "http" | "http2" | "tcp";
    /** Allow plain HTTP instead of redirecting it to HTTPS. @default false */
    allowInsecure?: boolean;
  };
  /** Replica bounds. */
  scale?: {
    /** @default 0 */
    minReplicas?: number;
    /** @default 10 */
    maxReplicas?: number;
  };
  /** Secrets the containers' `env` can reference with `{ secretRef }`. Names: lowercase letters, digits and `-`. */
  secrets?: Record<string, Redacted.Redacted<string> | string>;
  /**
   * Private registries. Pull with a managed identity (`identity`: its ARM
   * ID, or `"system"`) or with a username and a `passwordSecretRef`.
   */
  registries?: RegistryProps[];
  /** Managed identities of the app. */
  identity?: ManagedIdentityProps;
  /** Workload profile to run on. @default "Consumption" */
  workloadProfileName?: string;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface ContainerAppAttributes {
  /** Name of the app. */
  name: string;
  /** ARM ID of the app. */
  containerAppId: string;
  /** Resource group of the app. */
  resourceGroup: string;
  /** Location of the app. */
  location: string;
  /** Ingress FQDN, if the app has ingress. */
  fqdn: string | undefined;
  /** `https://<fqdn>`, if the app has ingress. */
  url: string | undefined;
  /** Latest revision. */
  latestRevisionName: string | undefined;
  /** Object ID of the system-assigned identity, if enabled. */
  principalId: string | undefined;
  /** Outbound IP addresses. */
  outboundIpAddresses: string[];
  /** User tags. */
  tags: Record<string, string>;
}

export interface ContainerApp extends Resource<
  "Azure.ContainerApps.ContainerApp",
  ContainerAppProps,
  ContainerAppAttributes,
  never,
  Providers
> {}

/**
 * An Azure Container App (`Microsoft.App/containerApps`): serverless
 * containers with HTTPS ingress, scale-to-zero and managed identities.
 *
 * Every change to the containers, scale or secrets rolls out a new revision.
 *
 * ### Running a Container
 * **Example:** Public HTTP app
 * ```typescript
 * const env = yield* Azure.ContainerApps.ManagedEnvironment("env", {
 *   resourceGroup: group.resourceGroupName,
 * });
 * const app = yield* Azure.ContainerApps.ContainerApp("api", {
 *   resourceGroup: group.resourceGroupName,
 *   environmentId: env.environmentId,
 *   containers: [{ image: "mcr.microsoft.com/k8se/quickstart:latest" }],
 *   ingress: { targetPort: 80 },
 * });
 * // app.url → https://api-....azurecontainerapps.io
 * ```
 *
 * **Example:** Secrets and a managed identity
 * ```typescript
 * const app = yield* Azure.ContainerApps.ContainerApp("worker", {
 *   resourceGroup: group.resourceGroupName,
 *   environmentId: env.environmentId,
 *   identity: { userAssigned: [identity.identityId] },
 *   secrets: { "db-password": Redacted.make(password) },
 *   containers: [{
 *     image: "myregistry.azurecr.io/worker:1.0",
 *     env: {
 *       AZURE_CLIENT_ID: identity.clientId,
 *       DB_PASSWORD: { secretRef: "db-password" },
 *     },
 *   }],
 *   registries: [{ server: "myregistry.azurecr.io", identity: identity.identityId }],
 * });
 * ```
 *
 * @resource
 */
export const ContainerApp = Resource<ContainerApp>("Azure.ContainerApps.ContainerApp");

const appName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 32, lowercase: true });

const getApp = (resourceGroup: string, name: string) =>
  Effect.flatMap(containerAppsClient, (client) =>
    orUndefinedIfNotFound(azure("containerApps.get", () => client.containerApps.get(resourceGroup, name))),
  );

/** The ARM body for the desired app. */
const desiredBody = (news: ContainerAppProps, location: string, tags: Record<string, string>): SdkContainerApp => ({
  location,
  tags,
  environmentId: news.environmentId,
  workloadProfileName: news.workloadProfileName ?? "Consumption",
  identity: identityFor(news.identity),
  configuration: {
    activeRevisionsMode: "Single",
    ingress: news.ingress
      ? {
          external: news.ingress.external ?? true,
          targetPort: news.ingress.targetPort,
          transport: news.ingress.transport ?? "auto",
          allowInsecure: news.ingress.allowInsecure ?? false,
        }
      : undefined,
    secrets: secretsBody(news.secrets),
    registries: news.registries,
  },
  template: {
    containers: containersBody(news.containers),
    scale: { minReplicas: news.scale?.minReplicas ?? 0, maxReplicas: news.scale?.maxReplicas ?? 10 },
  },
});

/**
 * The parts of an app Alchemy manages, normalized so a desired body and an
 * observed app compare equal when in sync. Secret values are excluded (ARM
 * never returns them); the digest tag covers them.
 */
export const managedView = (app: SdkContainerApp) => {
  const lower = (s: string | undefined) => s?.toLowerCase();
  return JSON.stringify({
    environmentId: lower(app.environmentId ?? app.managedEnvironmentId),
    workloadProfileName: lower(app.workloadProfileName ?? "Consumption"),
    identity: identityView(app.identity),
    ingress: app.configuration?.ingress
      ? {
          external: app.configuration.ingress.external ?? false,
          targetPort: app.configuration.ingress.targetPort,
          transport: lower(app.configuration.ingress.transport ?? "auto"),
          allowInsecure: app.configuration.ingress.allowInsecure ?? false,
        }
      : null,
    secrets: secretNamesView(app.configuration?.secrets),
    registries: registriesView(app.configuration?.registries),
    containers: containersView(app.template?.containers),
    scale: {
      min: app.template?.scale?.minReplicas ?? 0,
      max: app.template?.scale?.maxReplicas ?? 10,
    },
    tags: Object.entries(app.tags ?? {}).sort(),
  });
};

const toAttrs = (resourceGroup: string, name: string, app: SdkContainerApp): ContainerAppAttributes => {
  const fqdn = app.configuration?.ingress?.fqdn;
  return {
    name,
    containerAppId: app.id!,
    resourceGroup,
    location: app.location,
    fqdn,
    url: fqdn ? `https://${fqdn}` : undefined,
    latestRevisionName: app.latestRevisionName,
    principalId: app.identity?.principalId,
    outboundIpAddresses: app.outboundIpAddresses ?? [],
    tags: userTags(app.tags),
  };
};

export const ContainerAppProvider = () =>
  Provider.succeed(ContainerApp, {
    stables: ["name", "containerAppId", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, ["environmentId"]);
    }),

    list: () =>
      listOwned(
        "Microsoft.App/containerApps",
        (r) =>
          getApp(r.resourceGroup, r.name).pipe(
            Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o)),
          )
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* appName(id, olds.name));
      const observed = yield* getApp(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, instanceId, news, output }) {
      yield* ensureRegistered("Microsoft.App");
      const client = yield* containerAppsClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* appName(id, undefined));
      const tags = { ...(yield* desiredTags(id, news.tags)), [SECRETS_TAG]: secretsDigest(instanceId, news.secrets) };

      // Observe, then PUT only when the managed view differs. The PUT is an
      // upsert that rolls out a new revision.
      const observed = yield* getApp(resourceGroup, name);
      const location = yield* resolveLocation(resourceGroup, news.location, observed?.location ?? output?.location);
      const body = desiredBody(news, location, tags);
      if (observed !== undefined && managedView(observed) === managedView(body)) {
        return toAttrs(resourceGroup, name, observed);
      }
      const app = yield* azure("containerApps.createOrUpdate", () =>
        client.containerApps.createOrUpdate(resourceGroup, name, body),
      );
      return toAttrs(resourceGroup, name, app);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* containerAppsClient;
      yield* ignoreNotFound(
        azure("containerApps.delete", () => client.containerApps.delete(output.resourceGroup, output.name)),
      );
    }),
  });
