import type { BackupPolicy as SdkBackupPolicy, BasePolicyRuleUnion } from "@azure/arm-dataprotection";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, orUndefinedIfNotFound, physicalName } from "../Arm.ts";
import { armDiff } from "../internal/Diff.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { dataProtectionClient } from "./Client.ts";

/** A retention rule for backups tagged by when they ran, e.g. keep the first backup of each week for 12 weeks. */
export interface TaggedRetention {
  /** Tag name, e.g. `Daily`, `Weekly`, `Monthly`, `Yearly`. */
  tag: string;
  /** How long tagged backups are kept, ISO 8601 (`P30D`, `P12W`, `P12M`, `P10Y`). */
  duration: string;
  /** Which backups get the tag. */
  criteria: "FirstOfDay" | "FirstOfWeek" | "FirstOfMonth" | "FirstOfYear";
  /** Lower wins when a backup matches several tags. @default 25 (Daily), 20 (Weekly), 15 (Monthly), 10 (Yearly), else 5 */
  priority?: number;
}

export interface BackupPolicyProps {
  /** Resource group of the vault. Changing it replaces the policy. */
  resourceGroup: string;
  /** Name of the `Azure.DataProtection.BackupVault`. Changing it replaces the policy. */
  vault: string;
  /** Name of the policy. Generated when omitted. Changing it replaces the policy. */
  name?: string;
  /**
   * What the policy backs up, e.g. `Microsoft.ContainerService/managedClusters`,
   * `Microsoft.Storage/storageAccounts/blobServices` or `Microsoft.Compute/disks`.
   */
  datasourceType: string;
  /**
   * Where backups are kept: `OperationalStore` (snapshots next to the
   * source: AKS, disks, operational blob backup) or `VaultStore` (copies in
   * the vault: vaulted blob backup). @default "OperationalStore"
   */
  dataStore?: "OperationalStore" | "VaultStore";
  /**
   * Backup schedule as ISO 8601 repeating intervals, e.g.
   * `R/2025-01-01T02:00:00+00:00/P1D` (daily at 02:00 UTC) or
   * `R/2025-01-01T02:00:00+00:00/PT4H` (every 4 hours). Omit for
   * operational blob backup, which is continuous.
   */
  schedule?: string[];
  /** Time zone of the schedule, e.g. `UTC`. */
  timeZone?: string;
  /** @default "Discrete" for blobs, otherwise "Incremental" */
  backupType?: string;
  /** How long backups are kept unless a tagged rule says otherwise, ISO 8601. @default "P7D" */
  retention?: string;
  /** Longer retention for some backups, e.g. the first of each week. */
  taggedRetention?: TaggedRetention[];
  /**
   * Raw policy rules (`AzureBackupRule` and `AzureRetentionRule` objects in
   * the SDK's shape), used instead of the props above for anything they
   * can't express, such as copying to the vault tier.
   */
  policyRules?: BasePolicyRuleUnion[];
}

export interface BackupPolicyAttributes {
  /** Name of the policy. */
  name: string;
  /** ARM ID of the policy: the `policyId` of a backup instance. */
  policyId: string;
  /** Resource group of the vault. */
  resourceGroup: string;
  /** Name of the vault. */
  vault: string;
}

export interface BackupPolicy extends Resource<
  "Azure.DataProtection.BackupPolicy",
  BackupPolicyProps,
  BackupPolicyAttributes,
  never,
  Providers
> {}

/**
 * A backup policy in an `Azure.DataProtection.BackupVault`
 * (`backupVaults/backupPolicies`): when backups run and how long they are
 * kept. Azure doesn't allow editing most of a policy, so any change creates
 * a new policy, moves the backup instances to it, then deletes the old one
 * (with a pinned `name` the old one is deleted first, which fails while
 * instances use it).
 *
 * ### AKS
 * **Example:** Every 4 hours, kept 7 days, first of each day kept 30 days
 * ```typescript
 * const policy = yield* Azure.DataProtection.BackupPolicy("aks-policy", {
 *   resourceGroup: vault.resourceGroup,
 *   vault: vault.vaultName,
 *   datasourceType: "Microsoft.ContainerService/managedClusters",
 *   schedule: ["R/2025-01-01T02:00:00+00:00/PT4H"],
 *   retention: "P7D",
 *   taggedRetention: [{ tag: "Daily", duration: "P30D", criteria: "FirstOfDay" }],
 * });
 * ```
 *
 * ### Blobs
 * **Example:** Operational (continuous) blob backup kept 30 days
 * ```typescript
 * yield* Azure.DataProtection.BackupPolicy("blob-policy", {
 *   resourceGroup: vault.resourceGroup,
 *   vault: vault.vaultName,
 *   datasourceType: "Microsoft.Storage/storageAccounts/blobServices",
 *   retention: "P30D",
 * });
 * ```
 *
 * @resource
 */
export const BackupPolicy = Resource<BackupPolicy>("Azure.DataProtection.BackupPolicy");

const policyName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 50 });

const getPolicy = (resourceGroup: string, vault: string, name: string) =>
  Effect.flatMap(dataProtectionClient, (client) =>
    orUndefinedIfNotFound(azure("backupPolicies.get", () => client.backupPolicies.get(resourceGroup, vault, name))),
  );

const store = (dataStoreType: string) => ({ dataStoreType, objectType: "DataStoreInfoBase" });

const DEFAULT_PRIORITY: Record<string, number> = { Daily: 25, Weekly: 20, Monthly: 15, Yearly: 10 };

/** Rule name in the style of the portal: `BackupHourly`, `BackupDaily`, `BackupWeekly`. */
const backupRuleName = (schedule: string[]) => {
  const interval = schedule[0]?.split("/").at(-1) ?? "";
  if (/^PT\d+H$/i.test(interval)) return "BackupHourly";
  if (/^P1D$/i.test(interval)) return "BackupDaily";
  if (/^P1W$/i.test(interval)) return "BackupWeekly";
  return "BackupSchedule";
};

/** The policy rules the friendly props describe. */
export const policyRules = (p: BackupPolicyProps): BasePolicyRuleUnion[] => {
  if (p.policyRules !== undefined) return p.policyRules;
  const dataStore = p.dataStore ?? "OperationalStore";
  const tagged = p.taggedRetention ?? [];
  const retention = (name: string, duration: string, isDefault: boolean): BasePolicyRuleUnion => ({
    name,
    objectType: "AzureRetentionRule",
    isDefault,
    lifecycles: [
      {
        deleteAfter: { objectType: "AbsoluteDeleteOption", duration },
        sourceDataStore: store(dataStore),
        targetDataStoreCopySettings: [],
      },
    ],
  });
  const rules: BasePolicyRuleUnion[] = [
    retention("Default", p.retention ?? "P7D", true),
    ...tagged.map((t) => retention(t.tag, t.duration, false)),
  ];
  if (p.schedule !== undefined && p.schedule.length > 0) {
    const isBlob = p.datasourceType.toLowerCase().includes("blobservices");
    rules.push({
      name: backupRuleName(p.schedule),
      objectType: "AzureBackupRule",
      backupParameters: { objectType: "AzureBackupParams", backupType: p.backupType ?? (isBlob ? "Discrete" : "Incremental") },
      dataStore: store(dataStore),
      trigger: {
        objectType: "ScheduleBasedTriggerContext",
        schedule: { repeatingTimeIntervals: p.schedule, ...(p.timeZone !== undefined ? { timeZone: p.timeZone } : {}) },
        taggingCriteria: [
          { isDefault: true, taggingPriority: 99, tagInfo: { tagName: "Default" } },
          ...tagged.map((t) => ({
            isDefault: false,
            taggingPriority: t.priority ?? DEFAULT_PRIORITY[t.tag] ?? 5,
            tagInfo: { tagName: t.tag },
            criteria: [{ objectType: "ScheduleBasedBackupCriteria", absoluteCriteria: [t.criteria] }],
          })),
        ],
      },
    } as BasePolicyRuleUnion);
  }
  return rules;
};

const toAttrs = (resourceGroup: string, vault: string, name: string, id: string): BackupPolicyAttributes => ({
  name,
  policyId: id,
  resourceGroup,
  vault,
});

export const BackupPolicyProvider = () =>
  Provider.succeed(BackupPolicy, {
    stables: ["name", "policyId", "resourceGroup", "vault"],

    // Azure refuses most policy edits: every change is a new policy.
    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, [
        "vault",
        "datasourceType",
        "dataStore",
        "schedule",
        "timeZone",
        "backupType",
        "retention",
        "taggedRetention",
        "policyRules",
      ]);
    }),

    // Untagged child of the vault: deleted with it.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const vault = output?.vault ?? olds.vault;
      const name = output?.name ?? (yield* policyName(id, olds.name));
      const observed = yield* getPolicy(resourceGroup, vault, name);
      return observed === undefined ? undefined : toAttrs(resourceGroup, vault, name, observed.id!);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* dataProtectionClient;
      const { resourceGroup, vault } = news;
      const name = news.name ?? output?.name ?? (yield* policyName(id, undefined));
      // Content changes replace the policy, so an existing one is current.
      const observed = yield* getPolicy(resourceGroup, vault, name);
      if (observed !== undefined) return toAttrs(resourceGroup, vault, name, observed.id!);
      const policy: SdkBackupPolicy = {
        objectType: "BackupPolicy",
        datasourceTypes: [news.datasourceType],
        policyRules: policyRules(news),
      };
      const written = yield* azure("backupPolicies.createOrUpdate", () =>
        client.backupPolicies.createOrUpdate(resourceGroup, vault, name, { properties: policy }),
      );
      return toAttrs(resourceGroup, vault, name, written.id!);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* dataProtectionClient;
      yield* ignoreNotFound(
        azure("backupPolicies.delete", () => client.backupPolicies.delete(output.resourceGroup, output.vault, output.name)),
      );
    }),
  });
