import type { FlowLog as SdkFlowLog } from "@azure/arm-network";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import {
  azure,
  desiredTags,
  ensureRegistered,
  ignoreNotFound,
  isOwned,
  normalizeLocation,
  orUndefinedIfNotFound,
  physicalName,
  resolveLocation,
  resourceGroupOf,
  sameName,
  tagsDiffer,
  userTags,
} from "../Arm.ts";
import { armDiff } from "../internal/Diff.ts";
import { listOwned } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { networkClient } from "./Client.ts";

export interface FlowLogProps {
  /**
   * ARM ID of what to log: a virtual network, subnet or network interface.
   * (Azure retired new NSG flow logs; VNet flow logs replace them.)
   * Changing it replaces the flow log.
   */
  targetResourceId: string;
  /** ARM ID of the storage account (same region as the target) that receives the logs. */
  storageAccountId: string;
  /** Name of the flow log. Generated when omitted. Changing it replaces it. */
  name?: string;
  /**
   * Region of the target. Changing it replaces the flow log.
   * @default the target's resource group's location
   */
  location?: string;
  /**
   * Resource group of the region's Network Watcher. Azure creates one per
   * region (`NetworkWatcherRG`/`NetworkWatcher_<region>`) when the first
   * network is created; the flow log lives under it.
   * @default "NetworkWatcherRG"
   */
  networkWatcherResourceGroup?: string;
  /** Name of the Network Watcher. @default `NetworkWatcher_<location>` */
  networkWatcherName?: string;
  /** Days to keep log blobs; 0 keeps them forever. @default 7 */
  retentionDays?: number;
  /** Traffic analytics into a Log Analytics workspace (billed per GB processed). */
  trafficAnalytics?: {
    /** ARM ID of the workspace (`LogAnalyticsWorkspace.workspaceId`). */
    workspaceResourceId: string;
    /** Workspace GUID (`LogAnalyticsWorkspace.customerId`). */
    workspaceCustomerId: string;
    /** Workspace region. */
    workspaceRegion: string;
    /** Processing interval in minutes. @default 60 */
    intervalInMinutes?: 10 | 60;
  };
  /** @default true */
  enabled?: boolean;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface FlowLogAttributes {
  /** Name of the flow log. */
  name: string;
  /** ARM ID of the flow log. */
  flowLogId: string;
  /** Resource group of the Network Watcher. */
  resourceGroup: string;
  /** Name of the Network Watcher. */
  networkWatcherName: string;
  /** Region. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface FlowLog extends Resource<
  "Azure.Network.FlowLog",
  FlowLogProps,
  FlowLogAttributes,
  never,
  Providers
> {}

export class NetworkWatcherNotFound extends Data.TaggedError("Azure.NetworkWatcherNotFound")<{
  readonly message: string;
}> {}

/**
 * A virtual network flow log (`Microsoft.Network/networkWatchers/flowLogs`):
 * records of IP flows through a network, written to a storage account and
 * optionally analyzed in Log Analytics (traffic analytics).
 *
 * ### Logging a Network
 * **Example:** Flow logs with traffic analytics
 * ```typescript
 * yield* Azure.Network.FlowLog("vnet-flows", {
 *   targetResourceId: vnet.virtualNetworkId,
 *   storageAccountId: logsAccount.storageAccountId,
 *   trafficAnalytics: {
 *     workspaceResourceId: logs.workspaceId,
 *     workspaceCustomerId: logs.customerId,
 *     workspaceRegion: logs.location,
 *   },
 * });
 * ```
 *
 * @resource
 */
export const FlowLog = Resource<FlowLog>("Azure.Network.FlowLog");

const flowLogName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 80 });

const getFlowLog = (resourceGroup: string, watcher: string, name: string) =>
  Effect.flatMap(networkClient, (client) =>
    orUndefinedIfNotFound(azure("flowLogs.get", () => client.flowLogs.get(resourceGroup, watcher, name))),
  );

const view = (f: SdkFlowLog) => {
  const ta = f.flowAnalyticsConfiguration?.networkWatcherFlowAnalyticsConfiguration;
  return JSON.stringify({
    storage: (f.storageId ?? "").toLowerCase(),
    enabled: f.enabled ?? true,
    retention: f.retentionPolicy?.enabled ? (f.retentionPolicy.days ?? 0) : 0,
    analytics: ta?.enabled
      ? { workspace: (ta.workspaceResourceId ?? "").toLowerCase(), interval: ta.trafficAnalyticsInterval ?? 60 }
      : null,
  });
};

const toAttrs = (resourceGroup: string, watcher: string, name: string, f: SdkFlowLog): FlowLogAttributes => ({
  name,
  flowLogId: f.id!,
  resourceGroup,
  networkWatcherName: watcher,
  location: f.location ?? "",
  tags: userTags(f.tags),
});

const locationOf = (news: FlowLogProps, current: string | undefined) =>
  resolveLocation(resourceGroupOf(news.targetResourceId) ?? "", news.location, current).pipe(Effect.map(normalizeLocation));

export const FlowLogProvider = () =>
  Provider.succeed(FlowLog, {
    stables: ["name", "flowLogId", "resourceGroup", "networkWatcherName", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      const n = news as Record<string, unknown>;
      if (
        output !== undefined &&
        olds !== undefined &&
        typeof n.targetResourceId === "string" &&
        !sameName(n.targetResourceId, olds.targetResourceId)
      )
        return { action: "replace", deleteFirst: true } as const;
      // The flow log lives in the watcher's group, not a group of the user's.
      return armDiff({ ...(news as object), resourceGroup: undefined } as never, output, olds, [
        "networkWatcherResourceGroup",
        "networkWatcherName",
      ] as never);
    }),

    list: () =>
      listOwned("Microsoft.Network/networkWatchers/flowLogs", (r) =>
        getFlowLog(r.resourceGroup, r.parents[0]!, r.name).pipe(
          Effect.map((o) => o && toAttrs(r.resourceGroup, r.parents[0]!, r.name, o)),
        ),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.networkWatcherResourceGroup ?? "NetworkWatcherRG";
      const location = output?.location ?? (yield* locationOf(olds, undefined));
      const watcher = output?.networkWatcherName ?? olds.networkWatcherName ?? `NetworkWatcher_${location}`;
      const name = output?.name ?? (yield* flowLogName(id, olds.name));
      const observed = yield* getFlowLog(resourceGroup, watcher, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, watcher, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Network");
      const client = yield* networkClient;
      const location = yield* locationOf(news, output?.location);
      const resourceGroup = news.networkWatcherResourceGroup ?? "NetworkWatcherRG";
      const watcher = news.networkWatcherName ?? output?.networkWatcherName ?? `NetworkWatcher_${location}`;
      const name = news.name ?? output?.name ?? (yield* flowLogName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const retentionDays = news.retentionDays ?? 7;
      const ta = news.trafficAnalytics;
      const desired: SdkFlowLog = {
        targetResourceId: news.targetResourceId,
        storageId: news.storageAccountId,
        enabled: news.enabled ?? true,
        retentionPolicy: { enabled: retentionDays > 0, days: retentionDays },
        format: { type: "JSON", version: 2 },
        flowAnalyticsConfiguration: {
          networkWatcherFlowAnalyticsConfiguration: ta
            ? {
                enabled: true,
                workspaceId: ta.workspaceCustomerId,
                workspaceRegion: ta.workspaceRegion,
                workspaceResourceId: ta.workspaceResourceId,
                trafficAnalyticsInterval: ta.intervalInMinutes ?? 60,
              }
            : { enabled: false },
        },
      };

      let observed = yield* getFlowLog(resourceGroup, watcher, name);
      if (observed === undefined || view(observed) !== view(desired)) {
        const watcherExists = yield* orUndefinedIfNotFound(
          azure("networkWatchers.get", () => client.networkWatchers.get(resourceGroup, watcher)),
        );
        if (watcherExists === undefined) {
          return yield* new NetworkWatcherNotFound({
            message: `No Network Watcher ${resourceGroup}/${watcher}: Azure creates it with the region's first virtual network, or set networkWatcherResourceGroup/networkWatcherName.`,
          });
        }
        observed = yield* azure("flowLogs.createOrUpdate", () =>
          client.flowLogs.createOrUpdate(resourceGroup, watcher, name, { location, tags, ...desired }),
        );
      } else if (tagsDiffer(observed.tags, tags)) {
        observed = yield* azure("flowLogs.updateTags", () =>
          client.flowLogs.updateTags(resourceGroup, watcher, name, { tags }),
        );
      }
      return toAttrs(resourceGroup, watcher, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* networkClient;
      yield* ignoreNotFound(
        azure("flowLogs.delete", () => client.flowLogs.delete(output.resourceGroup, output.networkWatcherName, output.name)),
      );
    }),
  });
