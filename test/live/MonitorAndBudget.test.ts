/**
 * Live: diagnostic settings, an action group, a metric alert and a budget
 * scoped to the test resource group. Nothing here bills by the hour: a
 * capped Log Analytics workspace (purged on delete) and a storage account.
 * The action group only has a webhook to example.com, so no person is ever
 * notified. Run like test/live/Platform.test.ts:
 *
 *   AZURE_TOKEN_CREDENTIALS=AzureCliCredential ALCHEMY_AZURE_LIVE=1 \
 *   AZURE_SUBSCRIPTION_ID=... AZURE_LOCATION=eastus2 \
 *   bun test test/live/MonitorAndBudget.test.ts --timeout 3600000
 */
import * as Output from "alchemy/Output";
import { expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Azure from "../../src/index.ts";
import { enabled, lifecycle, test } from "../support/Live.ts";

test.provider.skipIf(!enabled)("alerts: diagnostic setting, action group, metric alert, budget", (stack) =>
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
      const account = yield* Azure.Storage.StorageAccount("data", { resourceGroup });

      const diag = yield* Azure.Monitor.DiagnosticSetting("blob-logs", {
        targetResourceId: Output.interpolate`${account.storageAccountId}/blobServices/default`,
        workspaceId: logs.workspaceId,
        logAnalyticsDestinationType: "Dedicated",
        logCategoryGroups: ["allLogs"],
        metricCategories: ["Transaction"],
      });
      const accountDiag = yield* Azure.Monitor.DiagnosticSetting("account-metrics", {
        targetResourceId: account.storageAccountId,
        workspaceId: logs.workspaceId,
        logAnalyticsDestinationType: "Dedicated",
        metricCategories: ["Transaction"],
      });
      const hooks = yield* Azure.Monitor.ActionGroup("hooks", {
        resourceGroup,
        webhookReceivers: [{ name: "hook", serviceUri: "https://example.com/alert", useCommonAlertSchema: true }],
      });
      const alert = yield* Azure.Monitor.MetricAlert("busy", {
        resourceGroup,
        scopes: [account.storageAccountId],
        severity: 3,
        description: "Storage transactions above 100000 in 15 minutes",
        criteria: [
          {
            metricName: "Transactions",
            aggregation: "Total",
            operator: "GreaterThan",
            threshold: 100000,
            dimensions: [{ name: "ApiName", values: ["GetBlob", "PutBlob"] }],
          },
        ],
        actionGroupIds: [hooks.actionGroupId],
      });
      const dynamic = yield* Azure.Monitor.MetricAlert("latency", {
        resourceGroup,
        scopes: [account.storageAccountId],
        criteria: [
          {
            metricName: "SuccessE2ELatency",
            aggregation: "Average",
            operator: "GreaterThan",
            dynamic: { sensitivity: "Low" },
          },
        ],
        targetResourceType: "Microsoft.Storage/storageAccounts",
        targetResourceRegion: group.location,
        actionGroupIds: [hooks.actionGroupId],
      });
      const budget = yield* Azure.CostManagement.Budget("budget", {
        scope: group.resourceGroupId,
        amount: 5,
        notifications: {
          actual90: { threshold: 90, contactGroups: [hooks.actionGroupId] },
          forecast100: { threshold: 100, thresholdType: "Forecasted", contactGroups: [hooks.actionGroupId] },
        },
      });

      return {
        resourceGroup,
        diag: diag.diagnosticSettingId,
        accountDiag: accountDiag.diagnosticSettingId,
        alert: alert.metricAlertId,
        dynamic: dynamic.metricAlertId,
        budget: budget.budgetId,
        startDate: budget.startDate,
      };
    }),
    (out) => {
      expect(out.diag).toMatch(/\/blobServices\/default\/providers\/Microsoft\.Insights\/diagnosticSettings\//i);
      expect(out.budget).toMatch(/\/providers\/Microsoft\.Consumption\/budgets\//i);
      expect(out.startDate).toMatch(/^\d{4}-\d{2}-01$/);
    },
  ),
);
