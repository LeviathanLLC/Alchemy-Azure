import type {
  DataCollectionRuleResource,
  DataFlow,
  DataSourcesSpec,
  DestinationsSpec,
  StreamDeclaration,
} from "@azure/arm-monitor";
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
import { monitorClient } from "./Client.ts";
import { covers } from "./internal/Covers.ts";

export interface DataCollectionRuleProps {
  /** Resource group to create the rule in. Changing it replaces the rule. */
  resourceGroup: string;
  /** Name of the rule (1-64 characters). Generated when omitted. Changing it replaces the rule. */
  name?: string;
  /**
   * Location of the rule: the region of the resources it collects from.
   * Changing it replaces the rule. @default the resource group's location
   */
  location?: string;
  /**
   * Kind of rule, e.g. `"Linux"` for AKS (Container Insights and Managed
   * Prometheus), `"Windows"`, `"Direct"` for the Logs Ingestion API. Changing
   * it replaces the rule. @default none (any)
   */
  kind?: string;
  /** Description. */
  description?: string;
  /** ARM ID of the data collection endpoint the rule's agents use (required for Managed Prometheus). */
  dataCollectionEndpointId?: string;
  /** Custom streams, for data sent with the Logs Ingestion API. */
  streamDeclarations?: Record<string, StreamDeclaration>;
  /** What to collect: `extensions` (Container Insights), `prometheusForwarder` (Managed Prometheus), `syslog`, `performanceCounters`, ... */
  dataSources?: DataSourcesSpec;
  /** Where to send it, each with a `name` the data flows refer to: `logAnalytics`, `monitoringAccounts` (Azure Monitor workspaces), ... */
  destinations?: DestinationsSpec;
  /** Which streams go to which destinations, with optional KQL transforms. */
  dataFlows?: DataFlow[];
  /** User tags. */
  tags?: Record<string, string>;
}

export interface DataCollectionRuleAttributes {
  /** Name of the rule. */
  name: string;
  /** ARM ID of the rule, for `Azure.Monitor.DataCollectionRuleAssociation`. */
  ruleId: string;
  /** The rule's immutable ID (`dcr-...`), used by the Logs Ingestion API. */
  immutableId: string;
  /** Resource group of the rule. */
  resourceGroup: string;
  /** Location of the rule. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface DataCollectionRule extends Resource<
  "Azure.Monitor.DataCollectionRule",
  DataCollectionRuleProps,
  DataCollectionRuleAttributes,
  never,
  Providers
> {}

/**
 * A data collection rule (`Microsoft.Insights/dataCollectionRules`): what
 * Azure Monitor agents collect and where they send it. A rule applies to a
 * resource through an `Azure.Monitor.DataCollectionRuleAssociation`.
 *
 * The rule's sections are passed to Azure as given (see the Azure Monitor
 * data collection rule structure); a redeploy compares them to what Azure
 * reports, ignoring defaults Azure adds.
 *
 * ### Container Insights for AKS
 * **Example:** Container logs and inventory to Log Analytics, with managed identity auth
 * ```typescript
 * const logs = yield* Azure.Monitor.LogAnalyticsWorkspace("logs", { resourceGroup, dailyQuotaGb: 1 });
 * const cluster = yield* Azure.ContainerService.ManagedCluster("aks", {
 *   resourceGroup,
 *   containerInsights: { logAnalyticsWorkspaceId: logs.workspaceId },
 * });
 * const rule = yield* Azure.Monitor.DataCollectionRule("ci-dcr", {
 *   resourceGroup,
 *   kind: "Linux",
 *   dataSources: {
 *     extensions: [
 *       {
 *         name: "ContainerInsightsExtension",
 *         extensionName: "ContainerInsights",
 *         streams: ["Microsoft-ContainerInsights-Group-Default"],
 *         extensionSettings: {
 *           dataCollectionSettings: { interval: "1m", namespaceFilteringMode: "Off", enableContainerLogV2: true },
 *         },
 *       },
 *     ],
 *   },
 *   destinations: { logAnalytics: [{ name: "ciworkspace", workspaceResourceId: logs.workspaceId }] },
 *   dataFlows: [{ streams: ["Microsoft-ContainerInsights-Group-Default"], destinations: ["ciworkspace"] }],
 * });
 * // The name `az aks enable-addons -a monitoring` uses.
 * yield* Azure.Monitor.DataCollectionRuleAssociation("ci-dcra", {
 *   resourceId: cluster.clusterId,
 *   name: "ContainerInsightsExtension",
 *   dataCollectionRuleId: rule.ruleId,
 * });
 * ```
 *
 * For Managed Prometheus, see `Azure.Monitor.AzureMonitorWorkspace`.
 *
 * @resource
 */
export const DataCollectionRule = Resource<DataCollectionRule>("Azure.Monitor.DataCollectionRule");

const ruleName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 64 });

const getRule = (resourceGroup: string, name: string) =>
  Effect.flatMap(monitorClient, (client) =>
    orUndefinedIfNotFound(azure("dataCollectionRules.get", () => client.dataCollectionRules.get(resourceGroup, name))),
  );

/** The rule body this resource manages. */
const spec = (p: DataCollectionRuleProps) => ({
  description: p.description,
  dataCollectionEndpointId: p.dataCollectionEndpointId,
  streamDeclarations: p.streamDeclarations,
  dataSources: p.dataSources,
  destinations: p.destinations,
  dataFlows: p.dataFlows,
});

const toAttrs = (resourceGroup: string, name: string, r: DataCollectionRuleResource): DataCollectionRuleAttributes => ({
  name,
  ruleId: r.id!,
  immutableId: r.immutableId ?? "",
  resourceGroup,
  location: r.location ?? "",
  tags: userTags(r.tags),
});

export const DataCollectionRuleProvider = () =>
  Provider.succeed(DataCollectionRule, {
    stables: ["name", "ruleId", "immutableId", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, ["kind"]);
    }),

    list: () =>
      listOwned("Microsoft.Insights/dataCollectionRules", (r) =>
        getRule(r.resourceGroup, r.name).pipe(Effect.map((rule) => rule && toAttrs(r.resourceGroup, r.name, rule))),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* ruleName(id, olds.name));
      const observed = yield* getRule(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, olds, output }) {
      yield* ensureRegistered("Microsoft.Insights");
      const client = yield* monitorClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* ruleName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const desired = spec(news);

      let observed = yield* getRule(resourceGroup, name);
      const inSync =
        observed !== undefined &&
        covers(observed, desired) &&
        // A section removed from the program isn't visible in `covers`.
        (olds === undefined || JSON.stringify(spec(olds)) === JSON.stringify(desired)) &&
        !tagsDiffer(observed.tags, tags);
      if (!inSync) {
        const location = yield* resolveLocation(resourceGroup, news.location, observed?.location ?? output?.location);
        // PUT replaces the whole rule.
        observed = yield* azure("dataCollectionRules.create", () =>
          client.dataCollectionRules.create(resourceGroup, name, {
            body: { location, tags, ...(news.kind ? { kind: news.kind as never } : {}), ...desired },
          }),
        );
      }
      return toAttrs(resourceGroup, name, observed!);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* monitorClient;
      yield* ignoreNotFound(
        azure("dataCollectionRules.delete", () => client.dataCollectionRules.delete(output.resourceGroup, output.name)),
      );
    }),
  });
