import type {
  ConfigurationStore as SdkStore,
  ConfigurationStoreUpdateParameters,
} from "@azure/arm-appconfiguration";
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
  tagsDiffer,
  userTags,
} from "../Arm.ts";
import { armDiff } from "../internal/Diff.ts";
import { listOwned } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { identityDiff } from "../internal/IdentityDiff.ts";
import { appConfigurationClient } from "./Client.ts";

export interface ConfigurationStoreProps {
  /** Resource group to create the store in. Changing it replaces the store. */
  resourceGroup: string;
  /**
   * Globally unique store name: 5-50 letters, digits and `-`. Generated when
   * omitted. Changing it replaces the store.
   */
  name?: string;
  /**
   * Location of the store. Changing it replaces the store.
   * @default the resource group's location
   */
  location?: string;
  /**
   * Pricing tier. `"free"` is limited to one store per subscription and
   * has no soft delete, private endpoints or replicas.
   * @default "free"
   */
  sku?: "free" | "developer" | "standard" | "premium";
  /**
   * Reject access keys: clients then need Entra ID and the `App
   * Configuration Data Reader`/`Owner` role. Set `armAuthenticationMode:
   * "Pass-through"` too so `KeyValue` resources keep working.
   * @default false
   */
  disableLocalAuth?: boolean;
  /** Allow access from the public internet. @default Azure's default: enabled unless a private endpoint exists */
  publicNetworkAccess?: "Enabled" | "Disabled";
  /**
   * How ARM (and so `KeyValue` resources) reaches the store's data:
   * `"Local"` uses the access keys, `"Pass-through"` the deploying
   * identity, which then needs `App Configuration Data Owner`.
   * @default "Local"
   */
  armAuthenticationMode?: "Local" | "Pass-through";
  /**
   * Days a deleted store stays recoverable (1-7; not on `"free"`). Azure only
   * sets it at creation; changing it replaces the store.
   * @default 7
   */
  softDeleteRetentionInDays?: number;
  /** Forbid purging a deleted store before its retention ends. Cannot be turned off once on. @default false */
  enablePurgeProtection?: boolean;
  /**
   * Purge the store after deleting it, freeing its globally unique name at
   * once. Has no effect on `"free"` stores (never soft-deleted) or with
   * purge protection on.
   * @default false
   */
  purgeOnDelete?: boolean;
  /** Give the store a system-assigned identity, e.g. to resolve Key Vault references. @default false */
  systemAssignedIdentity?: boolean;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface ConfigurationStoreAttributes {
  /** Name of the store. */
  name: string;
  /** Name of the store (alias of `name`). */
  storeName: string;
  /** ARM ID of the store: use it as a role-assignment scope. */
  storeId: string;
  /** Data-plane endpoint, e.g. `https://my-store.azconfig.io`. */
  endpoint: string;
  /** Principal ID of the system-assigned identity, if enabled. */
  principalId: string | undefined;
  /** Resource group of the store. */
  resourceGroup: string;
  /** Location of the store. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface ConfigurationStore extends Resource<
  "Azure.AppConfiguration.ConfigurationStore",
  ConfigurationStoreProps,
  ConfigurationStoreAttributes,
  never,
  Providers
> {}

/**
 * An Azure App Configuration store (`Microsoft.AppConfiguration/configurationStores`):
 * central application settings and feature flags, with
 * `Azure.AppConfiguration.KeyValue` for the entries.
 *
 * ### Creating a Store
 * **Example:** Free store an app reads with its identity
 * ```typescript
 * const config = yield* Azure.AppConfiguration.ConfigurationStore("config", { resourceGroup });
 * yield* Azure.Authorization.RoleAssignment("app-reads-config", {
 *   scope: config.storeId,
 *   roleDefinitionId: Azure.Authorization.BuiltInRole.AppConfigurationDataReader,
 *   principalId: identity.principalId,
 *   principalType: "ServicePrincipal",
 * });
 * ```
 *
 * @resource
 */
export const ConfigurationStore = Resource<ConfigurationStore>("Azure.AppConfiguration.ConfigurationStore");

const storeName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 50, lowercase: true, suffixLength: 8 });

const getStore = (resourceGroup: string, name: string) =>
  Effect.flatMap(appConfigurationClient, (client) =>
    orUndefinedIfNotFound(azure("configurationStores.get", () => client.configurationStores.get(resourceGroup, name))),
  );

const toAttrs = (resourceGroup: string, name: string, s: SdkStore): ConfigurationStoreAttributes => ({
  name,
  storeName: name,
  storeId: s.id!,
  endpoint: s.endpoint ?? `https://${name}.azconfig.io`,
  principalId: s.identity?.principalId,
  resourceGroup,
  location: s.location ?? "",
  tags: userTags(s.tags),
});

const hasSystemIdentity = (s: SdkStore) => String(s.identity?.type ?? "").includes("SystemAssigned");

export const ConfigurationStoreProvider = () =>
  Provider.succeed(ConfigurationStore, {
    stables: ["name", "storeName", "storeId", "endpoint", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      const replace = armDiff(news, output, olds, ["softDeleteRetentionInDays"]);
      return replace ?? (output === undefined ? undefined : identityDiff(news, olds, ["name", "storeName", "storeId", "endpoint", "resourceGroup", "location"]));
    }),

    list: () =>
      listOwned("Microsoft.AppConfiguration/configurationStores", (r) =>
        getStore(r.resourceGroup, r.name).pipe(Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o))),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* storeName(id, olds.name));
      const observed = yield* getStore(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.AppConfiguration");
      const client = yield* appConfigurationClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* storeName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const sku = news.sku ?? "free";
      const disableLocalAuth = news.disableLocalAuth ?? false;
      const authenticationMode = news.armAuthenticationMode ?? "Local";
      const identity = news.systemAssignedIdentity ?? false;

      let observed = yield* getStore(resourceGroup, name);
      if (observed === undefined) {
        const location = yield* resolveLocation(resourceGroup, news.location, output?.location);
        observed = yield* azure("configurationStores.create", () =>
          client.configurationStores.beginCreateAndWait(resourceGroup, name, {
            location,
            tags,
            sku: { name: sku },
            disableLocalAuth,
            dataPlaneProxy: { authenticationMode },
            ...(news.publicNetworkAccess ? { publicNetworkAccess: news.publicNetworkAccess } : {}),
            ...(sku === "free" ? {} : { softDeleteRetentionInDays: news.softDeleteRetentionInDays ?? 7 }),
            // Like Key Vault, `enablePurgeProtection: false` is only sent when needed.
            ...(news.enablePurgeProtection ? { enablePurgeProtection: true } : {}),
            ...(identity ? { identity: { type: "SystemAssigned" } } : {}),
          }),
        );
      } else {
        const patch: ConfigurationStoreUpdateParameters = {};
        if (observed.sku.name.toLowerCase() !== sku) patch.sku = { name: sku };
        if ((observed.disableLocalAuth ?? false) !== disableLocalAuth) patch.disableLocalAuth = disableLocalAuth;
        if ((observed.dataPlaneProxy?.authenticationMode ?? "Local") !== authenticationMode)
          patch.dataPlaneProxy = { ...observed.dataPlaneProxy, authenticationMode };
        if (news.publicNetworkAccess && observed.publicNetworkAccess !== news.publicNetworkAccess)
          patch.publicNetworkAccess = news.publicNetworkAccess;
        if (news.enablePurgeProtection && observed.enablePurgeProtection !== true) patch.enablePurgeProtection = true;
        if (hasSystemIdentity(observed) !== identity) patch.identity = { type: identity ? "SystemAssigned" : "None" };
        if (tagsDiffer(observed.tags, tags)) patch.tags = tags;
        if (Object.keys(patch).length > 0) {
          observed = yield* azure("configurationStores.update", () =>
            client.configurationStores.beginUpdateAndWait(resourceGroup, name, patch),
          );
        }
      }
      return toAttrs(resourceGroup, name, observed);
    }),

    delete: Effect.fn(function* ({ olds, output }) {
      const client = yield* appConfigurationClient;
      const existing = yield* getStore(output.resourceGroup, output.name);
      yield* ignoreNotFound(
        azure("configurationStores.delete", () =>
          client.configurationStores.beginDeleteAndWait(output.resourceGroup, output.name),
        ),
      );
      const softDeleted = existing !== undefined && existing.sku.name.toLowerCase() !== "free";
      if (olds?.purgeOnDelete && softDeleted && existing.enablePurgeProtection !== true) {
        yield* ignoreNotFound(
          azure("configurationStores.purgeDeleted", () =>
            client.configurationStores.beginPurgeDeletedAndWait(output.location, output.name),
          ),
        );
      }
    }),
  });
