import type { Workspace as SdkWorkspace } from "@azure/arm-operationalinsights";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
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
import { operationalInsightsClient } from "./Client.ts";

export interface LogAnalyticsWorkspaceProps {
  /** Resource group to create the workspace in. Changing it replaces the workspace. */
  resourceGroup: string;
  /** Name of the workspace: 4-63 letters, digits and hyphens. Generated when omitted. Changing it replaces the workspace. */
  name?: string;
  /**
   * Location of the workspace. Changing it replaces the workspace.
   * @default the resource group's location
   */
  location?: string;
  /** Pricing tier. @default "PerGB2018" (pay per GB ingested) */
  sku?: string;
  /** Days to keep data (30-730; the first 31 days are free on PerGB2018). @default 30 */
  retentionInDays?: number;
  /**
   * Daily ingestion cap in GB: ingestion stops for the day when it's reached.
   * A cheap guard against a runaway log volume. @default no cap
   */
  dailyQuotaGb?: number;
  /**
   * Deleted workspaces are soft-deleted for 14 days (recoverable by
   * recreating one with the same name). Delete permanently instead.
   * @default false
   */
  purgeOnDelete?: boolean;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface LogAnalyticsWorkspaceAttributes {
  /** Name of the workspace. */
  name: string;
  /** ARM ID of the workspace: pass it to `Azure.Monitor.ApplicationInsights`'s `workspaceId`. */
  workspaceId: string;
  /** The workspace's own GUID (`customerId`), which agents and Container Apps log to. */
  customerId: string;
  /** Primary shared key for agents (and a Container Apps environment's `logAnalytics.sharedKey`). */
  primarySharedKey: Redacted.Redacted<string>;
  /** Resource group of the workspace. */
  resourceGroup: string;
  /** Location of the workspace. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface LogAnalyticsWorkspace extends Resource<
  "Azure.Monitor.LogAnalyticsWorkspace",
  LogAnalyticsWorkspaceProps,
  LogAnalyticsWorkspaceAttributes,
  never,
  Providers
> {}

/**
 * A Log Analytics workspace (`Microsoft.OperationalInsights/workspaces`):
 * where Azure Monitor keeps logs and Application Insights telemetry.
 *
 * ### Sending Container Apps logs to a Workspace
 * **Example:** Workspace with a daily cap, used by a Container Apps environment
 * ```typescript
 * const logs = yield* Azure.Monitor.LogAnalyticsWorkspace("logs", { resourceGroup, dailyQuotaGb: 1 });
 * const env = yield* Azure.ContainerApps.ManagedEnvironment("env", {
 *   resourceGroup,
 *   logAnalytics: { customerId: logs.customerId, sharedKey: logs.primarySharedKey },
 * });
 * ```
 *
 * @resource
 */
export const LogAnalyticsWorkspace = Resource<LogAnalyticsWorkspace>("Azure.Monitor.LogAnalyticsWorkspace");

const workspaceName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 63 });

const getWorkspace = (resourceGroup: string, name: string) =>
  Effect.flatMap(operationalInsightsClient, (client) =>
    orUndefinedIfNotFound(azure("workspaces.get", () => client.workspaces.get(resourceGroup, name))),
  );

const sharedKey = (resourceGroup: string, name: string) =>
  Effect.flatMap(operationalInsightsClient, (client) =>
    azure("sharedKeys.getSharedKeys", () => client.sharedKeys.getSharedKeys(resourceGroup, name)),
  ).pipe(Effect.map((keys) => Redacted.make(keys.primarySharedKey ?? "")));

const toAttrs = (
  resourceGroup: string,
  name: string,
  w: SdkWorkspace,
  key: Redacted.Redacted<string>,
): LogAnalyticsWorkspaceAttributes => ({
  name,
  workspaceId: w.id!,
  customerId: w.customerId ?? "",
  primarySharedKey: key,
  resourceGroup,
  location: w.location,
  tags: userTags(w.tags),
});

/** Azure reports "no cap" as -1. */
const quotaOf = (w: SdkWorkspace) => w.workspaceCapping?.dailyQuotaGb ?? -1;

export const LogAnalyticsWorkspaceProvider = () =>
  Provider.succeed(LogAnalyticsWorkspace, {
    stables: ["name", "workspaceId", "customerId", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds);
    }),

    list: () =>
      listOwned("Microsoft.OperationalInsights/workspaces", (r) =>
        Effect.gen(function* () {
          const w = yield* getWorkspace(r.resourceGroup, r.name);
          if (w === undefined) return undefined;
          return toAttrs(r.resourceGroup, r.name, w, yield* sharedKey(r.resourceGroup, r.name));
        }),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* workspaceName(id, olds.name));
      const observed = yield* getWorkspace(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed, yield* sharedKey(resourceGroup, name));
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.OperationalInsights");
      const client = yield* operationalInsightsClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* workspaceName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const sku = news.sku ?? "PerGB2018";
      const retentionInDays = news.retentionInDays ?? 30;
      const dailyQuotaGb = news.dailyQuotaGb ?? -1;

      let observed = yield* getWorkspace(resourceGroup, name);
      const inSync =
        observed !== undefined &&
        (observed.sku?.name ?? "").toLowerCase() === sku.toLowerCase() &&
        observed.retentionInDays === retentionInDays &&
        quotaOf(observed) === dailyQuotaGb &&
        !tagsDiffer(observed.tags, tags);
      if (!inSync) {
        const location = yield* resolveLocation(resourceGroup, news.location, observed?.location ?? output?.location);
        observed = yield* azure("workspaces.createOrUpdate", () =>
          client.workspaces.createOrUpdate(resourceGroup, name, {
            location,
            tags,
            sku: { name: sku as never },
            retentionInDays,
            workspaceCapping: { dailyQuotaGb },
          }),
        );
      }
      return toAttrs(resourceGroup, name, observed!, yield* sharedKey(resourceGroup, name));
    }),

    delete: Effect.fn(function* ({ olds, output }) {
      const client = yield* operationalInsightsClient;
      yield* ignoreNotFound(
        azure("workspaces.delete", () =>
          client.workspaces.delete(output.resourceGroup, output.name, { force: olds?.purgeOnDelete === true }),
        ),
      );
    }),
  });
