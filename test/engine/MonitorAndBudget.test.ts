/**
 * Diagnostic settings, action groups, metric alerts and a cost budget,
 * through the real Alchemy engine against the in-memory fake ARM. The fake
 * fills in what Azure adds on read (receiver status, retention policies,
 * the metric namespace, timestamps with another format) so the zero-write
 * redeploy proves those don't cause perpetual diffs.
 */
import * as Test from "@alchemy.run/test/Bun";
import * as Output from "alchemy/Output";
import { afterAll, expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Azure from "../../src/index.ts";
import { startFakeArm } from "../support/FakeArm.ts";

const arm = startFakeArm({
  enrich: (path, body) => {
    const lower = path.toLowerCase();
    const props = body.properties;
    if (lower.includes("/providers/microsoft.insights/diagnosticsettings/")) {
      for (const l of props.logs ?? []) l.retentionPolicy = { enabled: false, days: 0 };
      for (const m of props.metrics ?? []) m.retentionPolicy = { enabled: false, days: 0 };
      // Azure names the default table layout explicitly.
      if (props.workspaceId) props.logAnalyticsDestinationType ??= null;
    } else if (/microsoft\.insights\/actiongroups\/[^/]+$/.test(lower)) {
      body.location = "Global";
      for (const r of props.webhookReceivers ?? []) Object.assign(r, { useAadAuth: false, useCommonAlertSchema: r.useCommonAlertSchema ?? false });
      for (const r of props.emailReceivers ?? []) Object.assign(r, { status: "Enabled", useCommonAlertSchema: r.useCommonAlertSchema ?? false });
    } else if (/microsoft\.insights\/metricalerts\/[^/]+$/.test(lower)) {
      for (const c of props.criteria?.allOf ?? []) c.metricNamespace ??= "Microsoft.Storage/storageAccounts";
      props.lastUpdatedTime = new Date().toISOString();
      body.location = "global";
    } else if (/microsoft\.consumption\/budgets\/[^/]+$/.test(lower)) {
      body.eTag = `"${crypto.randomUUID()}"`;
      const period = props.timePeriod;
      period.startDate = String(period.startDate).replace(".000Z", "Z");
      period.endDate ??= `${Number(period.startDate.slice(0, 4)) + 10}-${period.startDate.slice(5)}`;
      props.currentSpend = { amount: 0, unit: "USD" };
      // Azure returns notification keys lower-cased.
      props.notifications = Object.fromEntries(
        Object.entries(props.notifications ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
      );
    }
  },
  handle: ({ method, path }) =>
    method === "POST" && path.toLowerCase().endsWith("/sharedkeys")
      ? Response.json({ primarySharedKey: "primary-key", secondarySharedKey: "secondary-key" })
      : undefined,
});
afterAll(() => arm.stop());

const { test } = Test.make({
  providers: Azure.providers().pipe(
    Layer.provide(
      Azure.fromCredential(arm.credential, {
        subscriptionId: arm.subscriptionId,
        resourceManagerEndpoint: arm.url,
        location: "eastus",
      }),
    ),
  ),
});

const program = (o: { threshold: number; amount: number; categories: string[] }) =>
  Effect.gen(function* () {
    const group = yield* Azure.Resources.ResourceGroup("rg");
    const resourceGroup = group.resourceGroupName;
    const logs = yield* Azure.Monitor.LogAnalyticsWorkspace("logs", { resourceGroup, dailyQuotaGb: 1 });
    const account = yield* Azure.Storage.StorageAccount("data", { resourceGroup });

    const diag = yield* Azure.Monitor.DiagnosticSetting("blob-logs", {
      targetResourceId: Output.interpolate`${account.storageAccountId}/blobServices/default`,
      workspaceId: logs.workspaceId,
      logCategoryGroups: ["allLogs"],
      metricCategories: o.categories,
    });
    const oncall = yield* Azure.Monitor.ActionGroup("oncall", {
      resourceGroup,
      webhookReceivers: [{ name: "hook", serviceUri: "https://example.com/alert", useCommonAlertSchema: true }],
      emailReceivers: [{ name: "team", emailAddress: "team@example.com" }],
    });
    const alert = yield* Azure.Monitor.MetricAlert("busy", {
      resourceGroup,
      scopes: [account.storageAccountId],
      severity: 2,
      criteria: [{ metricName: "Transactions", aggregation: "Total", operator: "GreaterThan", threshold: o.threshold }],
      actionGroupIds: [oncall.actionGroupId],
    });
    const budget = yield* Azure.CostManagement.Budget("budget", {
      scope: group.resourceGroupId,
      amount: o.amount,
      notifications: {
        Actual80: { threshold: 80, contactGroups: [oncall.actionGroupId] },
        Forecast100: { threshold: 100, thresholdType: "Forecasted", contactRoles: ["Owner"] },
      },
    });

    return {
      diag: diag.diagnosticSettingId,
      actionGroup: oncall.actionGroupId,
      alert: alert.metricAlertId,
      budget: budget.budgetId,
      startDate: budget.startDate,
    };
  });

test.provider(
  "diagnostic settings, alerts and budgets",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const out = yield* stack.deploy(program({ threshold: 1000, amount: 10, categories: ["Transaction"] }));
      expect(out.diag).toMatch(/\/blobServices\/default\/providers\/Microsoft\.Insights\/diagnosticSettings\//);
      expect(out.budget).toMatch(/\/resourceGroups\/[^/]+\/providers\/Microsoft\.Consumption\/budgets\//i);
      expect(out.startDate).toMatch(/^\d{4}-\d{2}-01$/);

      const find = (fragment: string) => [...arm.resources.entries()].find(([k]) => k.includes(fragment))?.[1];
      const alert = find("/metricalerts/");
      expect(alert.properties.criteria["odata.type"]).toBe("Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria");
      expect(alert.properties.actions[0].actionGroupId).toBe(out.actionGroup);
      expect(find("/actiongroups/").properties.groupShortName).toMatch(/^[a-zA-Z0-9]{1,12}$/);

      let mark = arm.writes.length;
      yield* stack.deploy(program({ threshold: 1000, amount: 10, categories: ["Transaction"] }), { force: true });
      expect(arm.writes.slice(mark)).toEqual([]);

      mark = arm.writes.length;
      yield* stack.deploy(program({ threshold: 5000, amount: 25, categories: [] }));
      const writes = arm.writes.slice(mark);
      expect(writes.filter((w) => w.startsWith("DELETE"))).toEqual([]);
      expect(writes.length).toBe(3);
      expect(find("/metricalerts/").properties.criteria.allOf[0].threshold).toBe(5000);
      expect(find("/budgets/").properties.amount).toBe(25);
      expect(find("/budgets/").properties.timePeriod.startDate.slice(0, 10)).toBe(out.startDate);
      expect(find("/diagnosticsettings/").properties.metrics).toEqual([]);

      yield* stack.destroy();
      expect([...arm.resources.keys()]).toEqual([]);
    }),
  { timeout: 120_000 },
);
