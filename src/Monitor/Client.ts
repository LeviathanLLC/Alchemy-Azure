import { MonitorClient } from "@azure/arm-monitor";
import { MonitorClient as MonitorWorkspacesClient } from "@azure/arm-monitorworkspaces";
import { DashboardManagementClient } from "@azure/arm-dashboard";
import { OperationalInsightsManagementClient } from "@azure/arm-operationalinsights";
import { client } from "../Clients.ts";

export const operationalInsightsClient = client(
  "operationalinsights",
  (credential, subscriptionId, options) => new OperationalInsightsManagementClient(credential, subscriptionId, options),
);

export const monitorClient = client(
  "monitor",
  (credential, subscriptionId, options) => new MonitorClient(credential, subscriptionId, options),
);

/** `Microsoft.Monitor/accounts` (Azure Monitor workspaces). */
export const monitorWorkspacesClient = client(
  "monitorworkspaces",
  (credential, subscriptionId, options) => new MonitorWorkspacesClient(credential, subscriptionId, options),
);

/** `Microsoft.Dashboard/grafana` (Azure Managed Grafana). */
export const dashboardClient = client(
  "dashboard",
  (credential, subscriptionId, options) => new DashboardManagementClient(credential, subscriptionId, options),
);
