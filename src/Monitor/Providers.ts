import * as Layer from "effect/Layer";
import { ActionGroup, ActionGroupProvider } from "./ActionGroup.ts";
import { ApplicationInsights, ApplicationInsightsProvider } from "./ApplicationInsights.ts";
import { AzureMonitorWorkspace, AzureMonitorWorkspaceProvider } from "./AzureMonitorWorkspace.ts";
import { DataCollectionEndpoint, DataCollectionEndpointProvider } from "./DataCollectionEndpoint.ts";
import { DataCollectionRule, DataCollectionRuleProvider } from "./DataCollectionRule.ts";
import {
  DataCollectionRuleAssociation,
  DataCollectionRuleAssociationProvider,
} from "./DataCollectionRuleAssociation.ts";
import { DiagnosticSetting, DiagnosticSettingProvider } from "./DiagnosticSetting.ts";
import { Grafana, GrafanaProvider } from "./Grafana.ts";
import { LogAnalyticsWorkspace, LogAnalyticsWorkspaceProvider } from "./LogAnalyticsWorkspace.ts";
import { MetricAlert, MetricAlertProvider } from "./MetricAlert.ts";
import { PrometheusRuleGroup, PrometheusRuleGroupProvider } from "./PrometheusRuleGroup.ts";

/** Resource classes of this service. */
export const resources = [
  LogAnalyticsWorkspace,
  ApplicationInsights,
  DiagnosticSetting,
  ActionGroup,
  MetricAlert,
  AzureMonitorWorkspace,
  DataCollectionEndpoint,
  DataCollectionRule,
  DataCollectionRuleAssociation,
  Grafana,
  PrometheusRuleGroup,
] as const;

/** Provider layers of this service. */
export const layers = () =>
  Layer.mergeAll(
    LogAnalyticsWorkspaceProvider(),
    ApplicationInsightsProvider(),
    DiagnosticSettingProvider(),
    ActionGroupProvider(),
    MetricAlertProvider(),
    AzureMonitorWorkspaceProvider(),
    DataCollectionEndpointProvider(),
    DataCollectionRuleProvider(),
    DataCollectionRuleAssociationProvider(),
    GrafanaProvider(),
    PrometheusRuleGroupProvider(),
  );
