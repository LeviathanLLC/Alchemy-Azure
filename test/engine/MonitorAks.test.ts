/**
 * The Azure Monitor resources behind AKS monitoring (Azure Monitor
 * workspace, data collection endpoint, rules and associations, Managed
 * Grafana, Prometheus rule groups) through the real Alchemy engine and the
 * official `@azure/arm-monitor`, `@azure/arm-monitorworkspaces`,
 * `@azure/arm-dashboard` and `@azure/arm-resources` clients, against the
 * in-memory fake ARM.
 */
import * as Test from "@alchemy.run/test/Bun";
import { afterAll, expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Azure from "../../src/index.ts";
import { startFakeArm } from "../support/FakeArm.ts";

const arm = startFakeArm({
  enrich: (path, body) => {
    const lower = path.toLowerCase();
    const p = body.properties;
    if (/microsoft\.monitor\/accounts\/[^/]+$/.test(lower)) {
      p.accountId ??= crypto.randomUUID();
      p.metrics = { prometheusQueryEndpoint: `https://${body.name}.eastus.prometheus.monitor.azure.com` };
      const managed = `/subscriptions/x/resourceGroups/MA_${body.name}_eastus_managed/providers/Microsoft.Insights`;
      p.defaultIngestionSettings = {
        dataCollectionRuleResourceId: `${managed}/dataCollectionRules/${body.name}`,
        dataCollectionEndpointResourceId: `${managed}/dataCollectionEndpoints/${body.name}`,
      };
    } else if (/microsoft\.insights\/datacollectionendpoints\/[^/]+$/.test(lower)) {
      p.configurationAccess = { endpoint: `https://${body.name}.eastus-1.handler.control.monitor.azure.com` };
      p.logsIngestion = { endpoint: `https://${body.name}.eastus-1.ingest.monitor.azure.com` };
      p.metricsIngestion = { endpoint: `https://${body.name}.eastus-1.metrics.ingest.monitor.azure.com` };
    } else if (/microsoft\.insights\/datacollectionrules\/[^/]+$/.test(lower)) {
      p.immutableId ??= `dcr-${crypto.randomUUID().replace(/-/g, "")}`;
      // Azure echoes the destination's workspace GUID: extra fields must not cause diffs.
      for (const d of p.destinations?.logAnalytics ?? []) d.workspaceId = "11111111-1111-4111-8111-111111111111";
    } else if (/microsoft\.dashboard\/grafana\/[^/]+$/.test(lower)) {
      p.endpoint = `https://${body.name}-abcd.eus.grafana.azure.com`;
      p.grafanaVersion = "11.6.0";
      p.grafanaMajorVersion ??= "11";
      body.identity = { type: "SystemAssigned", principalId: body.identity?.principalId ?? crypto.randomUUID() };
    }
  },
  handle: ({ method, path }) =>
    method === "POST" && path.toLowerCase().endsWith("/sharedkeys")
      ? Response.json({ primarySharedKey: "a2V5", secondarySharedKey: "a2V5" })
      : undefined,
});
afterAll(() => arm.stop());

const { test } = Test.make({
  providers: Azure.providers().pipe(
    Layer.provide(
      Azure.fromCredential(arm.credential, {
        subscriptionId: arm.subscriptionId,
        resourceManagerEndpoint: arm.url,
      }),
    ),
  ),
});

const program = (opts: { description: string; transform?: string; apiKeys: boolean; interval: string }) =>
  Effect.gen(function* () {
    const group = yield* Azure.Resources.ResourceGroup("rg");
    const resourceGroup = group.resourceGroupName;
    const logs = yield* Azure.Monitor.LogAnalyticsWorkspace("logs", { resourceGroup });
    const prometheus = yield* Azure.Monitor.AzureMonitorWorkspace("prometheus", { resourceGroup });
    const endpoint = yield* Azure.Monitor.DataCollectionEndpoint("dce", { resourceGroup, kind: "Linux" });
    const promRule = yield* Azure.Monitor.DataCollectionRule("prom-dcr", {
      resourceGroup,
      kind: "Linux",
      description: opts.description,
      dataCollectionEndpointId: endpoint.endpointId,
      dataSources: {
        prometheusForwarder: [{ name: "PrometheusDataSource", streams: ["Microsoft-PrometheusMetrics"], labelIncludeFilter: {} }],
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
            extensionSettings: { dataCollectionSettings: { interval: "1m", namespaceFilteringMode: "Off" } },
          },
        ],
      },
      destinations: { logAnalytics: [{ name: "ciworkspace", workspaceResourceId: logs.workspaceId }] },
      dataFlows: [
        {
          streams: ["Microsoft-ContainerInsights-Group-Default"],
          destinations: ["ciworkspace"],
          ...(opts.transform ? { transformKql: opts.transform } : {}),
        },
      ],
    });
    // Any resource stands in for the AKS cluster here.
    const target = logs.workspaceId;
    const ruleAssociation = yield* Azure.Monitor.DataCollectionRuleAssociation("ci-dcra", {
      resourceId: target,
      name: "ContainerInsightsExtension",
      dataCollectionRuleId: ciRule.ruleId,
      description: opts.description,
    });
    const endpointAssociation = yield* Azure.Monitor.DataCollectionRuleAssociation("dcea", {
      resourceId: target,
      dataCollectionEndpointId: endpoint.endpointId,
    });
    const grafana = yield* Azure.Monitor.Grafana("grafana", {
      resourceGroup,
      apiKeys: opts.apiKeys,
      azureMonitorWorkspaceIds: [prometheus.workspaceId],
    });
    const rules = yield* Azure.Monitor.PrometheusRuleGroup("rules", {
      resourceGroup,
      scopes: [prometheus.workspaceId],
      interval: opts.interval,
      rules: [{ record: "job:up:sum", expression: "sum by (job) (up)" }],
    });
    return {
      resourceGroup,
      prometheus,
      endpoint,
      promRuleId: promRule.ruleId,
      ciRuleId: ciRule.ruleId,
      immutableId: ciRule.immutableId,
      ruleAssociationId: ruleAssociation.associationId,
      endpointAssociation,
      grafana,
      rulesId: rules.ruleGroupId,
    };
  });

const get = (id: string) => arm.resources.get(id.toLowerCase());

test.provider(
  "Azure Monitor workspace, data collection, Grafana and Prometheus rules lifecycle",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      // Create.
      const v1 = { description: "prometheus", apiKeys: false, interval: "PT1M" };
      const out = yield* stack.deploy(program(v1));
      expect(out.prometheus.prometheusQueryEndpoint).toContain("prometheus.monitor.azure.com");
      expect(out.prometheus.defaultDataCollectionRuleId).toContain("/MA_");
      expect(out.endpoint.configurationAccessEndpoint).toContain("handler.control.monitor.azure.com");
      expect(out.immutableId).toMatch(/^dcr-/);
      expect(get(out.promRuleId).properties.dataSources.prometheusForwarder[0].streams).toEqual([
        "Microsoft-PrometheusMetrics",
      ]);
      expect(get(out.ciRuleId).properties.destinations.logAnalytics[0].workspaceResourceId).toContain("workspaces");
      expect(out.endpointAssociation.name).toBe("configurationAccessEndpoint");
      expect(get(out.endpointAssociation.associationId).properties.dataCollectionEndpointId).toBe(out.endpoint.endpointId);
      expect(get(out.ruleAssociationId).properties.dataCollectionRuleId).toBe(out.ciRuleId);
      expect(out.grafana.principalId).not.toBe("");
      const grafana = get(out.grafana.grafanaId);
      expect(grafana.identity.type).toBe("SystemAssigned");
      expect(grafana.properties.grafanaIntegrations.azureMonitorWorkspaceIntegrations[0].azureMonitorWorkspaceResourceId).toBe(
        out.prometheus.workspaceId,
      );
      expect(get(out.rulesId).properties).toMatchObject({ interval: "PT1M", enabled: true, scopes: [out.prometheus.workspaceId] });

      // Unchanged redeploy: no writes.
      arm.writes.length = 0;
      yield* stack.deploy(program(v1), { force: true });
      expect(arm.writes).toEqual([]);

      // Update in place: rule description and transform, association, Grafana API keys, rule interval.
      arm.writes.length = 0;
      const v2 = { description: "metrics", transform: "source | where Namespace != 'kube-system'", apiKeys: true, interval: "PT5M" };
      const out2 = yield* stack.deploy(program(v2));
      expect(arm.writes.filter((w) => w.startsWith("DELETE"))).toEqual([]);
      expect(out2.promRuleId).toBe(out.promRuleId);
      expect(get(out.promRuleId).properties.description).toBe("metrics");
      expect(get(out.ciRuleId).properties.dataFlows[0].transformKql).toBe(v2.transform);
      expect(get(out.ruleAssociationId).properties.description).toBe("metrics");
      expect(get(out.grafana.grafanaId).properties.apiKey).toBe("Enabled");
      expect(arm.writes.some((w) => w.startsWith("PATCH") && w.toLowerCase().includes("microsoft.dashboard/grafana"))).toBe(true);
      expect(get(out.rulesId).properties.interval).toBe("PT5M");

      // Settled again.
      arm.writes.length = 0;
      yield* stack.deploy(program(v2), { force: true });
      expect(arm.writes).toEqual([]);

      // A section removed from the program is sent again (without it).
      arm.writes.length = 0;
      yield* stack.deploy(program({ ...v2, transform: undefined }));
      expect(arm.writes.filter((w) => w.toLowerCase().includes("datacollectionrules/"))).toHaveLength(1);

      // Destroy.
      yield* stack.destroy();
      for (const id of [out.promRuleId, out.ciRuleId, out.grafana.grafanaId, out.rulesId, out.prometheus.workspaceId])
        expect(get(id)).toBeUndefined();
    }),
  { timeout: 60_000 },
);
