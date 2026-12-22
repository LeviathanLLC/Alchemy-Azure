/**
 * Live: the Azure Monitor resources behind AKS monitoring, without a
 * cluster: an Azure Monitor workspace, a data collection endpoint, a
 * Managed Prometheus rule and a Container Insights rule, associations
 * (on a Log Analytics workspace, standing in for the cluster), a
 * Managed Grafana reading the Prometheus workspace, and a
 * Prometheus rule group. Grafana bills by the hour: the run keeps it for
 * minutes. Run like test/live/Platform.test.ts:
 *
 *   AZURE_TOKEN_CREDENTIALS=AzureCliCredential ALCHEMY_AZURE_LIVE=1 \
 *   AZURE_SUBSCRIPTION_ID=... AZURE_LOCATION=eastus2 \
 *   bun test test/live/MonitorAks.test.ts --timeout 3600000
 */
import { expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Azure from "../../src/index.ts";
import { enabled, lifecycle, test } from "../support/Live.ts";

test.provider.skipIf(!enabled)(
  "AKS monitoring: monitor workspace, data collection, Grafana, Prometheus rules",
  (stack) =>
    lifecycle(
      stack,
      Effect.gen(function* () {
        const group = yield* Azure.Resources.ResourceGroup("rg");
        const resourceGroup = group.resourceGroupName;

        const logs = yield* Azure.Monitor.LogAnalyticsWorkspace("logs", {
          resourceGroup,
          dailyQuotaGb: 0.1,
          purgeOnDelete: true,
        });
        const prometheus = yield* Azure.Monitor.AzureMonitorWorkspace("prometheus", { resourceGroup });
        const endpoint = yield* Azure.Monitor.DataCollectionEndpoint("prometheus-dce", { resourceGroup, kind: "Linux" });
        const promRule = yield* Azure.Monitor.DataCollectionRule("prometheus-dcr", {
          resourceGroup,
          kind: "Linux",
          description: "Managed Prometheus",
          dataCollectionEndpointId: endpoint.endpointId,
          dataSources: {
            prometheusForwarder: [
              { name: "PrometheusDataSource", streams: ["Microsoft-PrometheusMetrics"], labelIncludeFilter: {} },
            ],
          },
          destinations: { monitoringAccounts: [{ name: "MonitoringAccount1", accountResourceId: prometheus.workspaceId }] },
          dataFlows: [{ streams: ["Microsoft-PrometheusMetrics"], destinations: ["MonitoringAccount1"] }],
        });
        const ciRule = yield* Azure.Monitor.DataCollectionRule("ci-dcr", {
          resourceGroup,
          kind: "Linux",
          dataSources: {
            extensions: [
              {
                name: "ContainerInsightsExtension",
                extensionName: "ContainerInsights",
                streams: ["Microsoft-ContainerInsights-Group-Default"],
                extensionSettings: {
                  dataCollectionSettings: { interval: "1m", namespaceFilteringMode: "Off", enableContainerLogV2: true },
                },
              },
            ],
          },
          destinations: { logAnalytics: [{ name: "ciworkspace", workspaceResourceId: logs.workspaceId }] },
          dataFlows: [{ streams: ["Microsoft-ContainerInsights-Group-Default"], destinations: ["ciworkspace"] }],
        });
        // A Log Analytics workspace accepts associations, so it stands in for the cluster.
        const ciAssociation = yield* Azure.Monitor.DataCollectionRuleAssociation("ci-dcra", {
          resourceId: logs.workspaceId,
          name: "ContainerInsightsExtension",
          dataCollectionRuleId: ciRule.ruleId,
        });
        const promAssociation = yield* Azure.Monitor.DataCollectionRuleAssociation("prometheus-dcra", {
          resourceId: logs.workspaceId,
          name: "ContainerInsightsMetricsExtension",
          dataCollectionRuleId: promRule.ruleId,
          description: "Managed Prometheus",
        });
        const grafana = yield* Azure.Monitor.Grafana("grafana", {
          resourceGroup,
          azureMonitorWorkspaceIds: [prometheus.workspaceId],
        });
        yield* Azure.Authorization.RoleAssignment("grafana-reads-prometheus", {
          scope: prometheus.workspaceId,
          roleDefinitionId: "b0d8363b-8ddd-447d-831f-62ca05bff136", // Monitoring Data Reader
          principalId: grafana.principalId,
          principalType: "ServicePrincipal",
        });
        const rules = yield* Azure.Monitor.PrometheusRuleGroup("rules", {
          resourceGroup,
          scopes: [prometheus.workspaceId],
          description: "Recording rules",
          rules: [
            { record: "job:up:sum", expression: "sum by (job) (up)", labels: { team: "platform" } },
            {
              alert: "TargetDown",
              expression: "up == 0",
              for: "PT5M",
              severity: 3,
              annotations: { summary: "A scrape target is down" },
              resolveConfiguration: { autoResolved: true, timeToResolve: "PT10M" },
            },
          ],
        });
        return {
          resourceGroup,
          prometheus,
          endpoint,
          immutableId: promRule.immutableId,
          ciAssociation: ciAssociation.associationId,
          promAssociation: promAssociation.associationId,
          grafana,
          rules: rules.ruleGroupId,
        };
      }),
      (out) => {
        expect(out.prometheus.prometheusQueryEndpoint).toContain("prometheus.monitor.azure.com");
        expect(out.prometheus.defaultDataCollectionRuleId).toMatch(/\/dataCollectionRules\//i);
        expect(out.prometheus.defaultDataCollectionEndpointId).toMatch(/\/dataCollectionEndpoints\//i);
        expect(out.endpoint.configurationAccessEndpoint).toContain("monitor.azure.com");
        expect(out.immutableId).toMatch(/^dcr-/);
        expect(out.ciAssociation).toContain("/dataCollectionRuleAssociations/ContainerInsightsExtension");
        expect(out.promAssociation).toContain("/dataCollectionRuleAssociations/ContainerInsightsMetricsExtension");
        expect(out.grafana.endpoint).toContain("grafana.azure.com");
        expect(out.grafana.principalId).not.toBe("");
        expect(out.rules).toContain("prometheusRuleGroups");
      },
    ),
  { timeout: 3_600_000 },
);
