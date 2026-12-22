import type { DiagnosticSettingsResource } from "@azure/arm-monitor";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ensureRegistered, ignoreNotFound, orUndefinedIfNotFound, physicalName, sameName } from "../Arm.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { monitorClient } from "./Client.ts";

export interface DiagnosticSettingProps {
  /**
   * ARM ID of the resource whose logs and metrics to export, e.g. a storage
   * account's blob service (`${account.storageAccountId}/blobServices/default`), a
   * key vault or a web app. Changing it replaces the setting.
   */
  targetResourceId: string;
  /** Setting name (1-260 characters). Generated when omitted. Changing it replaces the setting. */
  name?: string;
  /** ARM ID of a Log Analytics workspace to send to. */
  workspaceId?: string;
  /**
   * Log Analytics table layout: `"Dedicated"` writes each category to its own
   * resource-specific table, `"AzureDiagnostics"` to the shared legacy table.
   * Only meaningful with `workspaceId`. @default Azure's default for the resource type
   */
  logAnalyticsDestinationType?: "Dedicated" | "AzureDiagnostics";
  /** ARM ID of a storage account to archive to. */
  storageAccountId?: string;
  /** ARM ID of an Event Hubs namespace authorization rule to stream to. */
  eventHubAuthorizationRuleId?: string;
  /** Event hub to stream to. @default a hub per category, created by Azure */
  eventHubName?: string;
  /**
   * Log category groups to export, such as `"allLogs"` or `"audit"`.
   * @default []
   */
  logCategoryGroups?: string[];
  /**
   * Individual log categories to export, such as `"StorageRead"`. Use either
   * these or `logCategoryGroups`. @default []
   */
  logCategories?: string[];
  /** Metric categories to export, usually `["AllMetrics"]` (or e.g. `"Transaction"`). @default [] */
  metricCategories?: string[];
}

export interface DiagnosticSettingAttributes {
  /** Name of the setting. */
  name: string;
  /** ARM ID of the setting. */
  diagnosticSettingId: string;
  /** ARM ID of the resource whose telemetry is exported. */
  targetResourceId: string;
}

export interface DiagnosticSetting extends Resource<
  "Azure.Monitor.DiagnosticSetting",
  DiagnosticSettingProps,
  DiagnosticSettingAttributes,
  never,
  Providers
> {}

/**
 * A diagnostic setting (`Microsoft.Insights/diagnosticSettings`): exports a
 * resource's platform logs and metrics to a Log Analytics workspace, a
 * storage account and/or an event hub. Give at least one destination and at
 * least one log or metric category; which categories exist depends on the
 * resource type (`az monitor diagnostic-settings categories list --resource <id>`).
 *
 * Diagnostic settings carry no tags, so an existing setting with the same
 * name on the same resource is adopted silently. A resource allows at most
 * five settings.
 *
 * ### Sending resource logs to Log Analytics
 * **Example:** Blob read/write/delete logs and transaction metrics
 * ```typescript
 * const logs = yield* Azure.Monitor.LogAnalyticsWorkspace("logs", { resourceGroup, dailyQuotaGb: 1 });
 * yield* Azure.Monitor.DiagnosticSetting("blob-logs", {
 *   targetResourceId: Output.interpolate`${account.storageAccountId}/blobServices/default`,
 *   workspaceId: logs.workspaceId,
 *   logCategoryGroups: ["allLogs"],
 *   metricCategories: ["Transaction"],
 * });
 * ```
 *
 * @resource
 */
export const DiagnosticSetting = Resource<DiagnosticSetting>("Azure.Monitor.DiagnosticSetting");

const settingName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 260 });

const getSetting = (targetResourceId: string, name: string) =>
  Effect.flatMap(monitorClient, (client) =>
    orUndefinedIfNotFound(
      azure("diagnosticSettings.get", () => client.diagnosticSettings.get(uri(targetResourceId), name)),
    ),
  );

/** The SDK puts the resource URI after a `/` of its own. */
const uri = (armId: string) => armId.replace(/^\/+/, "");

const lower = (value: string | undefined) => (value ?? "").toLowerCase();
const sorted = (values: Iterable<string>) => [...values].sort();

/** What a setting exports, normalized: only enabled categories count. */
const view = (s: DiagnosticSettingsResource, destinationType: string) => ({
  workspaceId: lower(s.workspaceId),
  storageAccountId: lower(s.storageAccountId),
  eventHubAuthorizationRuleId: lower(s.eventHubAuthorizationRuleId),
  eventHubName: s.eventHubName ?? "",
  destinationType: lower(destinationType),
  groups: sorted((s.logs ?? []).filter((l) => l.enabled && l.categoryGroup).map((l) => lower(l.categoryGroup))),
  categories: sorted((s.logs ?? []).filter((l) => l.enabled && l.category).map((l) => lower(l.category))),
  metrics: sorted((s.metrics ?? []).filter((m) => m.enabled).map((m) => lower(m.category))),
});

const desiredSetting = (news: DiagnosticSettingProps): DiagnosticSettingsResource => ({
  ...(news.workspaceId ? { workspaceId: news.workspaceId } : {}),
  ...(news.logAnalyticsDestinationType ? { logAnalyticsDestinationType: news.logAnalyticsDestinationType } : {}),
  ...(news.storageAccountId ? { storageAccountId: news.storageAccountId } : {}),
  ...(news.eventHubAuthorizationRuleId ? { eventHubAuthorizationRuleId: news.eventHubAuthorizationRuleId } : {}),
  ...(news.eventHubName ? { eventHubName: news.eventHubName } : {}),
  logs: [
    ...(news.logCategoryGroups ?? []).map((categoryGroup) => ({ categoryGroup, enabled: true })),
    ...(news.logCategories ?? []).map((category) => ({ category, enabled: true })),
  ],
  metrics: (news.metricCategories ?? []).map((category) => ({ category, enabled: true })),
});

const toAttrs = (targetResourceId: string, name: string, s: DiagnosticSettingsResource): DiagnosticSettingAttributes => ({
  name,
  diagnosticSettingId: s.id ?? `${targetResourceId}/providers/Microsoft.Insights/diagnosticSettings/${name}`,
  targetResourceId,
});

export const DiagnosticSettingProvider = () =>
  Provider.succeed(DiagnosticSetting, {
    stables: ["name", "diagnosticSettingId", "targetResourceId"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      const pinned = typeof n.name === "string";
      for (const [key, current] of [
        ["name", output.name],
        ["targetResourceId", output.targetResourceId],
      ] as const) {
        if (n[key] === undefined) continue;
        if (!isResolved(n[key]) || !sameName(n[key] as string, current))
          return { action: "replace", deleteFirst: pinned } as const;
      }
      return undefined;
    }),

    // Untagged extension resource: deleted with its target, nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const targetResourceId = output?.targetResourceId ?? olds.targetResourceId;
      const name = output?.name ?? (yield* settingName(id, olds.name));
      const observed = yield* getSetting(targetResourceId, name);
      return observed === undefined ? undefined : toAttrs(targetResourceId, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, news, olds, output }) {
      yield* ensureRegistered("Microsoft.Insights");
      const client = yield* monitorClient;
      const { targetResourceId } = news;
      const name = news.name ?? output?.name ?? (yield* settingName(id, undefined));
      const desired = desiredSetting(news);

      const observed = yield* getSetting(targetResourceId, name);
      // Azure reports no table layout both for its default and for resource
      // types that ignore the choice (storage always uses dedicated tables):
      // a null is in sync unless the program changed the prop.
      const wanted = news.logAnalyticsDestinationType ?? "";
      const reported =
        observed?.logAnalyticsDestinationType ??
        (wanted === (olds?.logAnalyticsDestinationType ?? "") ? wanted : "");
      const inSync =
        observed !== undefined &&
        JSON.stringify(view(observed, reported)) === JSON.stringify(view(desired, wanted));
      if (inSync) return toAttrs(targetResourceId, name, observed);

      // PUT replaces the whole setting.
      const setting = yield* azure("diagnosticSettings.createOrUpdate", () =>
        client.diagnosticSettings.createOrUpdate(uri(targetResourceId), name, desired),
      );
      return toAttrs(targetResourceId, name, setting);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* monitorClient;
      // A setting outlives a deleted target (and reattaches to a new one of the
      // same name), so delete it explicitly; a missing target is fine.
      yield* ignoreNotFound(
        azure("diagnosticSettings.delete", () => client.diagnosticSettings.delete(uri(output.targetResourceId), output.name)),
      );
    }),
  });
