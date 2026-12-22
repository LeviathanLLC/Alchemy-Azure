import type { FunctionAppConfig, Site } from "@azure/arm-appservice";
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
import { webClient } from "../Clients.ts";
import { armDiff } from "../internal/Diff.ts";
import { reveal } from "../internal/Redaction.ts";
import type { Providers } from "../Providers.ts";
import { identityFor, type ManagedIdentityProps } from "../Web/WebApp.ts";
import { listOwned } from "../internal/List.ts";

export type FunctionsRuntimeName = "node" | "python" | "dotnet-isolated" | "java" | "powershell" | "custom";

/**
 * The user-assigned identity a Function App uses to reach its storage
 * account (host storage and the deployment container).
 */
export interface StorageIdentity {
  /** ARM ID of the identity (`identity.identityId`). */
  userAssignedIdentityId: string;
  /** Client ID of the identity (`identity.clientId`). */
  clientId: string;
}

export interface FunctionAppProps {
  /** Resource group to create the app in. Changing it replaces the app. */
  resourceGroup: string;
  /**
   * ARM ID of the Flex Consumption plan that runs the app
   * (`plan.appServicePlanId` of an `Azure.Functions.FlexConsumptionPlan`).
   */
  serverFarmId: string;
  /**
   * Globally unique app name (2-60 letters, digits and `-`); the app is
   * served at `https://<name>.azurewebsites.net`. Generated when omitted.
   * Changing it replaces the app.
   */
  name?: string;
  /**
   * Location of the app; must match the plan's. Changing it replaces the app.
   * @default the resource group's location
   */
  location?: string;
  /** Language runtime and version, e.g. `{ name: "node", version: "22" }`. */
  runtime: {
    name: FunctionsRuntimeName;
    version: string;
  };
  /**
   * Storage the Functions host uses (`AzureWebJobsStorage`) and the blob
   * container code packages are deployed to. Access is identity-based: no
   * connection strings. Grant the identity `Storage Blob Data Owner` on the
   * account (plus Queue/Table Data Contributor for those triggers).
   */
  storage: {
    /** Name of the storage account (`account.storageAccountName`). */
    accountName: string;
    /**
     * URL of the blob container that holds deployment packages, e.g.
     * `${account.primaryEndpoints.blob}${container.containerName}`.
     */
    deploymentContainerUrl: string;
    /**
     * User-assigned identity to reach the storage with. Recommended: it
     * exists before the app, so its role assignments can be in place when
     * the app starts.
     * @default the app's system-assigned identity (enabled automatically)
     */
    identity?: StorageIdentity;
  };
  /** Scaling limits. */
  scale?: {
    /** Maximum instances, 1-1000. @default 100 */
    maximumInstanceCount?: number;
    /** Memory per instance: 512, 2048 or 4096. @default 2048 */
    instanceMemoryMB?: number;
  };
  /**
   * App settings, exposed to functions as environment variables. Alchemy
   * owns the full set: settings not listed here (and not generated from
   * `storage`) are removed. Wrap secrets in `Redacted.make`.
   *
   * Flex Consumption sets the runtime from `runtime`: don't set
   * `FUNCTIONS_WORKER_RUNTIME` or `FUNCTIONS_EXTENSION_VERSION`. The
   * identity-based host storage settings (`AzureWebJobsStorage__accountName`,
   * `AzureWebJobsStorage__credential`, `AzureWebJobsStorage__clientId`) are
   * generated from `storage`.
   */
  appSettings?: Record<string, string | Redacted.Redacted<string>>;
  /**
   * Additional managed identities. The storage identity is attached
   * automatically.
   */
  identity?: ManagedIdentityProps;
  /** Redirect HTTP to HTTPS. @default true */
  httpsOnly?: boolean;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface FunctionAppAttributes {
  /** Name of the app. */
  name: string;
  /** ARM ID of the app. */
  functionAppId: string;
  /** Resource group of the app. */
  resourceGroup: string;
  /** Location of the app. */
  location: string;
  /** Default host name, `<name>.azurewebsites.net`. */
  defaultHostName: string;
  /** `https://<defaultHostName>`. */
  url: string;
  /** Object ID of the system-assigned identity, if enabled. */
  principalId: string | undefined;
  /** User tags. */
  tags: Record<string, string>;
}

export interface FunctionApp extends Resource<
  "Azure.Functions.FunctionApp",
  FunctionAppProps,
  FunctionAppAttributes,
  never,
  Providers
> {}

/**
 * An Azure Function App on the Flex Consumption plan (`Microsoft.Web/sites`,
 * kind `functionapp,linux`): the runtime, scaling limits, identity-based host
 * storage, deployment container and app settings.
 *
 * This resource provisions the app, not its code. Deploy code separately:
 * `func azure functionapp publish <name>`, `az functionapp deployment source
 * config-zip`, or the `Azure/functions-action` GitHub Action. Packages land in
 * `storage.deploymentContainerUrl`.
 *
 * ### Creating a Function App
 * **Example:** Node.js app with identity-based storage
 * ```typescript
 * const account = yield* Azure.Storage.StorageAccount("fnstore", {
 *   resourceGroup: group.resourceGroupName,
 *   allowSharedKeyAccess: false,
 * });
 * const packages = yield* Azure.Storage.BlobContainer("packages", {
 *   resourceGroup: group.resourceGroupName,
 *   storageAccount: account.storageAccountName,
 * });
 * const identity = yield* Azure.ManagedIdentity.UserAssignedIdentity("fn", {
 *   resourceGroup: group.resourceGroupName,
 * });
 * yield* Azure.Authorization.RoleAssignment("fn-storage", {
 *   scope: account.storageAccountId,
 *   roleDefinitionId: Azure.Authorization.BuiltInRole.StorageBlobDataOwner,
 *   principalId: identity.principalId,
 *   principalType: "ServicePrincipal",
 * });
 * const plan = yield* Azure.Functions.FlexConsumptionPlan("plan", {
 *   resourceGroup: group.resourceGroupName,
 * });
 * const app = yield* Azure.Functions.FunctionApp("api", {
 *   resourceGroup: group.resourceGroupName,
 *   serverFarmId: plan.appServicePlanId,
 *   runtime: { name: "node", version: "22" },
 *   storage: {
 *     accountName: account.storageAccountName,
 *     deploymentContainerUrl: Output.interpolate`${account.primaryEndpoints.blob}${packages.containerName}`,
 *     identity: { userAssignedIdentityId: identity.identityId, clientId: identity.clientId },
 *   },
 *   appSettings: { NODE_ENV: "production" },
 * });
 * ```
 *
 * @resource
 */
export const FunctionApp = Resource<FunctionApp>("Azure.Functions.FunctionApp");

const appName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 60, lowercase: true });

const getApp = (resourceGroup: string, name: string) =>
  Effect.flatMap(webClient, (client) =>
    orUndefinedIfNotFound(azure("webApps.get", () => client.webApps.get(resourceGroup, name))),
  );

/** Managed identities: the user's, plus whatever the storage identity needs. */
export const appIdentity = (news: Pick<FunctionAppProps, "identity" | "storage">) => {
  const storageIdentity = news.storage.identity;
  const userAssigned = [...(news.identity?.userAssigned ?? [])];
  if (
    storageIdentity &&
    !userAssigned.some((id) => id.toLowerCase() === storageIdentity.userAssignedIdentityId.toLowerCase())
  ) {
    userAssigned.push(storageIdentity.userAssignedIdentityId);
  }
  return identityFor({
    systemAssigned: news.identity?.systemAssigned === true || storageIdentity === undefined,
    userAssigned,
  });
};

/** The Flex Consumption `functionAppConfig` for the props. */
export const functionAppConfig = (news: Pick<FunctionAppProps, "runtime" | "storage" | "scale">): FunctionAppConfig => ({
  deployment: {
    storage: {
      type: "blobContainer",
      value: news.storage.deploymentContainerUrl,
      authentication: news.storage.identity
        ? { type: "UserAssignedIdentity", userAssignedIdentityResourceId: news.storage.identity.userAssignedIdentityId }
        : { type: "SystemAssignedIdentity" },
    },
  },
  runtime: { name: news.runtime.name, version: news.runtime.version },
  scaleAndConcurrency: {
    maximumInstanceCount: news.scale?.maximumInstanceCount ?? 100,
    instanceMemoryMB: news.scale?.instanceMemoryMB ?? 2048,
  },
});

/** The full app-settings set: identity-based host storage + the user's settings. */
export const appSettingsFor = (news: Pick<FunctionAppProps, "storage" | "appSettings">): Record<string, string> => ({
  AzureWebJobsStorage__accountName: news.storage.accountName,
  ...(news.storage.identity
    ? {
        AzureWebJobsStorage__credential: "managedidentity",
        AzureWebJobsStorage__clientId: news.storage.identity.clientId,
      }
    : {}),
  ...Object.fromEntries(Object.entries(news.appSettings ?? {}).map(([key, value]) => [key, reveal(value)])),
});

/** The parts of `functionAppConfig` Alchemy manages, normalized for comparison. */
const configKey = (config: FunctionAppConfig | undefined) =>
  JSON.stringify({
    storageType: config?.deployment?.storage?.type?.toLowerCase(),
    storageUrl: config?.deployment?.storage?.value?.replace(/\/$/, "").toLowerCase(),
    authType: config?.deployment?.storage?.authentication?.type?.toLowerCase(),
    authIdentity: config?.deployment?.storage?.authentication?.userAssignedIdentityResourceId?.toLowerCase() ?? null,
    runtime: config?.runtime?.name?.toLowerCase(),
    version: config?.runtime?.version,
    maxInstances: config?.scaleAndConcurrency?.maximumInstanceCount,
    memory: config?.scaleAndConcurrency?.instanceMemoryMB,
  });

const identityKey = (identity: Site["identity"]) =>
  JSON.stringify({
    type: (identity?.type ?? "None").replace(/\s/g, "").toLowerCase(),
    user: Object.keys(identity?.userAssignedIdentities ?? {}).map((k) => k.toLowerCase()).sort(),
  });

const toAttrs = (resourceGroup: string, name: string, site: Site): FunctionAppAttributes => {
  const defaultHostName = site.defaultHostName ?? `${name}.azurewebsites.net`;
  return {
    name,
    functionAppId: site.id!,
    resourceGroup,
    location: site.location,
    defaultHostName,
    url: `https://${defaultHostName}`,
    principalId: site.identity?.principalId,
    tags: userTags(site.tags),
  };
};

export const FunctionAppProvider = () =>
  Provider.succeed(FunctionApp, {
    stables: ["name", "functionAppId", "resourceGroup", "location", "defaultHostName", "url"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds);
    }),

    list: () =>
      listOwned(
        "Microsoft.Web/sites",
        (r) =>
          getApp(r.resourceGroup, r.name).pipe(
            Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o)),
          ),
        (r) => r.kind?.includes("functionapp") === true,
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* appName(id, olds.name));
      const observed = yield* getApp(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Web");
      const client = yield* webClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* appName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const identity = appIdentity(news);
      const config = functionAppConfig(news);
      const httpsOnly = news.httpsOnly ?? true;

      // Observe.
      let observed = yield* getApp(resourceGroup, name);

      // Ensure + sync the site. PUT is an upsert; skip it when in sync.
      const inSync =
        observed !== undefined &&
        observed.serverFarmId?.toLowerCase() === news.serverFarmId.toLowerCase() &&
        (observed.httpsOnly ?? false) === httpsOnly &&
        identityKey(observed.identity) === identityKey(identity) &&
        configKey(observed.functionAppConfig) === configKey(config) &&
        !tagsDiffer(observed.tags, tags);
      if (!inSync) {
        const location = yield* resolveLocation(resourceGroup, news.location, observed?.location ?? output?.location);
        observed = yield* azure("webApps.createOrUpdate", () =>
          client.webApps.createOrUpdate(resourceGroup, name, {
            location,
            kind: "functionapp,linux",
            reserved: true,
            serverFarmId: news.serverFarmId,
            httpsOnly,
            identity,
            functionAppConfig: config,
            // Flex Consumption takes its runtime from functionAppConfig, not linuxFxVersion.
            siteConfig: { minTlsVersion: "1.2", ftpsState: "Disabled", http20Enabled: true },
            tags,
          }),
        );
      }

      // Sync app settings: Alchemy owns the full set.
      const desiredSettings = appSettingsFor(news);
      const current = yield* azure("webApps.listApplicationSettings", () =>
        client.webApps.listApplicationSettings(resourceGroup, name),
      );
      const sorted = (r: Record<string, string> | undefined) => JSON.stringify(Object.entries(r ?? {}).sort());
      if (sorted(current.properties) !== sorted(desiredSettings)) {
        yield* azure("webApps.updateApplicationSettings", () =>
          client.webApps.updateApplicationSettings(resourceGroup, name, { properties: desiredSettings }),
        );
      }
      return toAttrs(resourceGroup, name, observed!);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* webClient;
      yield* ignoreNotFound(
        azure("webApps.delete", () => client.webApps.delete(output.resourceGroup, output.name)),
      );
    }),
  });
