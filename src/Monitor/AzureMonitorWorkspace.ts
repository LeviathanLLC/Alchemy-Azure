import type { AzureMonitorWorkspaceResource } from "@azure/arm-monitorworkspaces";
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
import { monitorWorkspacesClient } from "./Client.ts";

export interface AzureMonitorWorkspaceProps {
  /** Resource group to create the workspace in. Changing it replaces the workspace. */
  resourceGroup: string;
  /**
   * Name of the workspace: 4-44 letters, digits and hyphens. Generated when
   * omitted. Changing it replaces the workspace.
   */
  name?: string;
  /**
   * Location of the workspace. Changing it replaces the workspace.
   * @default the resource group's location
   */
  location?: string;
  /** Whether the query and ingestion endpoints are reachable from the internet. @default "Enabled" */
  publicNetworkAccess?: "Enabled" | "Disabled";
  /** User tags. */
  tags?: Record<string, string>;
}

export interface AzureMonitorWorkspaceAttributes {
  /** Name of the workspace. */
  name: string;
  /** ARM ID of the workspace: a data collection rule's `monitoringAccounts` destination, and Grafana's integration. */
  workspaceId: string;
  /** The workspace's own immutable ID. */
  accountId: string;
  /** Prometheus query endpoint (PromQL), for Grafana or `promtool`. */
  prometheusQueryEndpoint: string;
  /** ARM ID of the data collection rule Azure created for the workspace, in its managed resource group. */
  defaultDataCollectionRuleId: string;
  /** ARM ID of the data collection endpoint Azure created for the workspace, in its managed resource group. */
  defaultDataCollectionEndpointId: string;
  /** Resource group of the workspace. */
  resourceGroup: string;
  /** Location of the workspace. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface AzureMonitorWorkspace extends Resource<
  "Azure.Monitor.AzureMonitorWorkspace",
  AzureMonitorWorkspaceProps,
  AzureMonitorWorkspaceAttributes,
  never,
  Providers
> {}

/**
 * An Azure Monitor workspace (`Microsoft.Monitor/accounts`): the store for
 * Azure Monitor managed service for Prometheus metrics, such as an AKS
 * cluster's.
 *
 * Azure creates a managed resource group (`MA_<name>_<location>_managed`)
 * with a default data collection endpoint and rule for the workspace, and
 * deletes it with the workspace. That group belongs to Azure, not to the
 * stack: `alchemy nuke` never lists it.
 *
 * ### Managed Prometheus for AKS
 * **Example:** Cluster metrics to a workspace, dashboards in Grafana
 * ```typescript
 * const cluster = yield* Azure.ContainerService.ManagedCluster("aks", {
 *   resourceGroup,
 *   managedPrometheus: { enabled: true },
 * });
 * const prometheus = yield* Azure.Monitor.AzureMonitorWorkspace("prometheus", { resourceGroup });
 * const endpoint = yield* Azure.Monitor.DataCollectionEndpoint("prometheus-dce", { resourceGroup, kind: "Linux" });
 * const rule = yield* Azure.Monitor.DataCollectionRule("prometheus-dcr", {
 *   resourceGroup,
 *   kind: "Linux",
 *   dataCollectionEndpointId: endpoint.endpointId,
 *   dataSources: {
 *     prometheusForwarder: [{ name: "PrometheusDataSource", streams: ["Microsoft-PrometheusMetrics"], labelIncludeFilter: {} }],
 *   },
 *   destinations: { monitoringAccounts: [{ name: "MonitoringAccount1", accountResourceId: prometheus.workspaceId }] },
 *   dataFlows: [{ streams: ["Microsoft-PrometheusMetrics"], destinations: ["MonitoringAccount1"] }],
 * });
 * // The names `az aks update --enable-azure-monitor-metrics` uses.
 * yield* Azure.Monitor.DataCollectionRuleAssociation("prometheus-dcra", {
 *   resourceId: cluster.clusterId,
 *   name: "ContainerInsightsMetricsExtension",
 *   dataCollectionRuleId: rule.ruleId,
 * });
 * yield* Azure.Monitor.DataCollectionRuleAssociation("prometheus-dcea", {
 *   resourceId: cluster.clusterId,
 *   name: "configurationAccessEndpoint",
 *   dataCollectionEndpointId: endpoint.endpointId,
 * });
 * const grafana = yield* Azure.Monitor.Grafana("grafana", {
 *   resourceGroup,
 *   azureMonitorWorkspaceIds: [prometheus.workspaceId],
 * });
 * yield* Azure.Authorization.RoleAssignment("grafana-reads-prometheus", {
 *   scope: prometheus.workspaceId,
 *   roleDefinitionId: "b0d8363b-8ddd-447d-831f-62ca05bff136", // Monitoring Data Reader
 *   principalId: grafana.principalId,
 *   principalType: "ServicePrincipal",
 * });
 * ```
 *
 * @resource
 */
export const AzureMonitorWorkspace = Resource<AzureMonitorWorkspace>("Azure.Monitor.AzureMonitorWorkspace");

const workspaceName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 44 });

const getWorkspace = (resourceGroup: string, name: string) =>
  Effect.flatMap(monitorWorkspacesClient, (client) =>
    orUndefinedIfNotFound(
      azure("azureMonitorWorkspaces.get", () => client.azureMonitorWorkspaces.get(resourceGroup, name)),
    ),
  );

const toAttrs = (resourceGroup: string, name: string, w: AzureMonitorWorkspaceResource): AzureMonitorWorkspaceAttributes => ({
  name,
  workspaceId: w.id!,
  accountId: w.properties?.accountId ?? "",
  prometheusQueryEndpoint: w.properties?.metrics?.prometheusQueryEndpoint ?? "",
  defaultDataCollectionRuleId: w.properties?.defaultIngestionSettings?.dataCollectionRuleResourceId ?? "",
  defaultDataCollectionEndpointId: w.properties?.defaultIngestionSettings?.dataCollectionEndpointResourceId ?? "",
  resourceGroup,
  location: w.location ?? "",
  tags: userTags(w.tags),
});

export const AzureMonitorWorkspaceProvider = () =>
  Provider.succeed(AzureMonitorWorkspace, {
    stables: [
      "name",
      "workspaceId",
      "accountId",
      "prometheusQueryEndpoint",
      "defaultDataCollectionRuleId",
      "defaultDataCollectionEndpointId",
      "resourceGroup",
      "location",
    ],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds);
    }),

    list: () =>
      listOwned("Microsoft.Monitor/accounts", (r) =>
        getWorkspace(r.resourceGroup, r.name).pipe(Effect.map((w) => w && toAttrs(r.resourceGroup, r.name, w))),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* workspaceName(id, olds.name));
      const observed = yield* getWorkspace(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Monitor");
      const client = yield* monitorWorkspacesClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* workspaceName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const publicNetworkAccess = news.publicNetworkAccess ?? "Enabled";

      let observed = yield* getWorkspace(resourceGroup, name);
      const inSync =
        observed !== undefined &&
        (observed.properties?.publicNetworkAccess ?? "Enabled") === publicNetworkAccess &&
        !tagsDiffer(observed.tags, tags);
      if (!inSync) {
        const location = yield* resolveLocation(resourceGroup, news.location, observed?.location ?? output?.location);
        observed = yield* azure("azureMonitorWorkspaces.createOrUpdate", () =>
          client.azureMonitorWorkspaces.createOrUpdate(resourceGroup, name, {
            location,
            tags,
            properties: { publicNetworkAccess },
          }),
        );
        // The create response can precede the default ingestion settings.
        if (observed.properties?.defaultIngestionSettings?.dataCollectionRuleResourceId === undefined) {
          observed = (yield* getWorkspace(resourceGroup, name)) ?? observed;
        }
      }
      return toAttrs(resourceGroup, name, observed!);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* monitorWorkspacesClient;
      // Deletes the workspace's managed resource group with it.
      yield* ignoreNotFound(
        azure("azureMonitorWorkspaces.delete", () =>
          client.azureMonitorWorkspaces.delete(output.resourceGroup, output.name),
        ),
      );
    }),
  });
