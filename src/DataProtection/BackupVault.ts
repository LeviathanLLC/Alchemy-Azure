import type { BackupVaultResource } from "@azure/arm-dataprotection";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import {
  azure,
  desiredTags,
  ensureRegistered,
  hasCode,
  ignoreNotFound,
  isOwned,
  orUndefinedIfNotFound,
  physicalName,
  resolveLocation,
  retryWhile,
  tagsDiffer,
  userTags,
} from "../Arm.ts";
import { armDiff } from "../internal/Diff.ts";
import { listOwned } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { dataProtectionClient } from "./Client.ts";

export interface BackupVaultProps {
  /** Resource group to create the vault in. Changing it replaces the vault. */
  resourceGroup: string;
  /**
   * Name of the vault: 2-50 letters, digits and hyphens, starting with a
   * letter. Generated when omitted. Changing it replaces the vault.
   */
  name?: string;
  /** Location of the vault. Changing it replaces the vault. @default the resource group's location */
  location?: string;
  /**
   * Redundancy of the vault's storage. Azure fixes it at creation, so
   * changing it replaces the vault. @default "LocallyRedundant"
   */
  redundancy?: "LocallyRedundant" | "ZoneRedundant" | "GeoRedundant";
  /**
   * Restore to the paired region. Needs `GeoRedundant`; once enabled Azure
   * doesn't allow turning it off. @default Azure's default (off)
   */
  crossRegionRestore?: boolean;
  /**
   * Days soft-deleted backups are kept (14-180). Azure requires always-on
   * soft delete for new vaults, so it can't be turned off: a deleted backup
   * instance, of any tier (AKS included), stays soft-deleted this long and
   * blocks deleting its policy and the vault until Azure purges it.
   * @default Azure's default (14)
   */
  softDeleteRetentionDays?: number;
  /**
   * Immutability: `Unlocked` blocks deleting recovery points early, `Locked`
   * does so permanently (irreversible). @default Azure's default (`Disabled`)
   */
  immutability?: "Disabled" | "Unlocked" | "Locked";
  /** Azure Monitor alerts for every failed job. @default Azure's default (on) */
  alertsForAllJobFailures?: boolean;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface BackupVaultAttributes {
  /** Name of the vault. */
  name: string;
  /** Name of the vault (alias of `name`). */
  vaultName: string;
  /** ARM ID of the vault. */
  vaultId: string;
  /** Resource group of the vault. */
  resourceGroup: string;
  /** Location of the vault. */
  location: string;
  /** Object ID of the vault's system-assigned identity: grant it access to what it backs up. */
  principalId: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface BackupVault extends Resource<
  "Azure.DataProtection.BackupVault",
  BackupVaultProps,
  BackupVaultAttributes,
  never,
  Providers
> {}

/**
 * An Azure Backup vault (`Microsoft.DataProtection/backupVaults`), for
 * backing up AKS clusters, blobs, managed disks and PostgreSQL servers with
 * `Azure.DataProtection.BackupPolicy` and `Azure.DataProtection.BackupInstance`.
 * The vault always has a system-assigned identity (`principalId`), which
 * needs roles on the resources it protects.
 *
 * Azure requires always-on soft delete on new vaults: a deleted backup
 * instance, of any tier (AKS included), stays soft-deleted for
 * `softDeleteRetentionDays`, and its policy and the vault can't be deleted
 * until Azure purges it.
 * A deleted vault itself is kept soft-deleted (empty, free) for a day
 * before Azure purges it; there is no API to purge it sooner.
 *
 * ### Creating a Vault
 * **Example:** Locally redundant vault (the cheapest)
 * ```typescript
 * const vault = yield* Azure.DataProtection.BackupVault("backups", {
 *   resourceGroup: group.resourceGroupName,
 * });
 * ```
 *
 * @resource
 */
export const BackupVault = Resource<BackupVault>("Azure.DataProtection.BackupVault");

const vaultName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 50 });

const getVault = (resourceGroup: string, name: string) =>
  Effect.flatMap(dataProtectionClient, (client) =>
    orUndefinedIfNotFound(azure("backupVaults.get", () => client.backupVaults.get(resourceGroup, name))),
  );

/** The settings this resource manages, normalized; unset props are left to Azure. */
export const vaultView = (v: BackupVaultResource["properties"] | undefined, news: BackupVaultProps) => {
  const soft = v?.securitySettings?.softDeleteSettings;
  return JSON.stringify({
    crossRegionRestore:
      news.crossRegionRestore === undefined ? null : v?.featureSettings?.crossRegionRestoreSettings?.state === "Enabled",
    softDeleteDays: news.softDeleteRetentionDays === undefined ? null : (soft?.retentionDurationInDays ?? null),
    immutability: news.immutability === undefined ? null : (v?.securitySettings?.immutabilitySettings?.state ?? "Disabled"),
    alerts:
      news.alertsForAllJobFailures === undefined
        ? null
        : (v?.monitoringSettings?.azureMonitorAlertSettings?.alertsForAllJobFailures ?? "Enabled") === "Enabled",
  });
};

const desiredProperties = (news: BackupVaultProps): BackupVaultResource["properties"] => ({
  storageSettings: [{ datastoreType: "VaultStore", type: news.redundancy ?? "LocallyRedundant" }],
  ...(news.crossRegionRestore !== undefined
    ? { featureSettings: { crossRegionRestoreSettings: { state: news.crossRegionRestore ? "Enabled" : "Disabled" } } }
    : {}),
  ...(news.softDeleteRetentionDays !== undefined || news.immutability !== undefined
    ? {
        securitySettings: {
          ...(news.softDeleteRetentionDays !== undefined
            ? { softDeleteSettings: { state: "AlwaysOn", retentionDurationInDays: news.softDeleteRetentionDays } }
            : {}),
          ...(news.immutability !== undefined ? { immutabilitySettings: { state: news.immutability } } : {}),
        },
      }
    : {}),
  ...(news.alertsForAllJobFailures !== undefined
    ? {
        monitoringSettings: {
          azureMonitorAlertSettings: { alertsForAllJobFailures: news.alertsForAllJobFailures ? "Enabled" : "Disabled" },
        },
      }
    : {}),
});

const toAttrs = (resourceGroup: string, name: string, v: BackupVaultResource): BackupVaultAttributes => ({
  name,
  vaultName: name,
  vaultId: v.id!,
  resourceGroup,
  location: v.location ?? "",
  principalId: v.identity?.principalId ?? "",
  tags: userTags(v.tags),
});

/**
 * Deleting the vault right after its last backup instance can fail while
 * Azure finishes removing the instance.
 */
const retryHasItems = retryWhile(
  (e) =>
    e.statusCode === 409 ||
    hasCode("UserErrorBackupVaultHasProtectedItems", "BMSUserErrorVaultHasProtectedItems", "UserErrorDppDatasourceAlreadyHasBackupInstance")(e) ||
    /protected items|backup instances/i.test(e.message),
  { times: 30, spacing: "20 seconds" },
);

export const BackupVaultProvider = () =>
  Provider.succeed(BackupVault, {
    stables: ["name", "vaultName", "vaultId", "resourceGroup", "location", "principalId"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      const replace = armDiff(news, output, olds, []);
      if (replace !== undefined || output === undefined) return replace;
      const n = news as { redundancy?: unknown; name?: unknown };
      if ((n.redundancy ?? "LocallyRedundant") !== (olds?.redundancy ?? "LocallyRedundant"))
        return { action: "replace", deleteFirst: typeof n.name === "string" } as const;
      return undefined;
    }),

    list: () =>
      listOwned("Microsoft.DataProtection/backupVaults", (r) =>
        Effect.map(getVault(r.resourceGroup, r.name), (v) => (v === undefined ? undefined : toAttrs(r.resourceGroup, r.name, v))),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* vaultName(id, olds.name));
      const observed = yield* getVault(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.DataProtection");
      const client = yield* dataProtectionClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* vaultName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const observed = yield* getVault(resourceGroup, name);
      const properties = desiredProperties(news);
      if (
        observed !== undefined &&
        observed.identity?.type?.includes("SystemAssigned") &&
        vaultView(observed.properties, news) === vaultView(properties, news) &&
        !tagsDiffer(observed.tags, tags)
      ) {
        return toAttrs(resourceGroup, name, observed);
      }
      const location = yield* resolveLocation(resourceGroup, news.location, observed?.location ?? output?.location);
      const written = yield* azure("backupVaults.createOrUpdate", () =>
        client.backupVaults.createOrUpdate(resourceGroup, name, {
          location,
          tags,
          identity: { type: "SystemAssigned" },
          properties: {
            ...observed?.properties,
            ...properties,
            // Azure fixes redundancy at creation: resend what it has.
            storageSettings: observed?.properties.storageSettings ?? properties.storageSettings,
          },
        }),
      );
      return toAttrs(resourceGroup, name, written);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* dataProtectionClient;
      yield* ignoreNotFound(
        azure("backupVaults.delete", () => client.backupVaults.delete(output.resourceGroup, output.name)),
      ).pipe(retryHasItems);
    }),
  });
