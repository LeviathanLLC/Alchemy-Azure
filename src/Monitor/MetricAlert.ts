import type { MetricAlertResource, MultiMetricCriteriaUnion } from "@azure/arm-monitor";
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
  tagsDiffer,
  userTags,
} from "../Arm.ts";
import { armDiff } from "../internal/Diff.ts";
import { listOwned } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { monitorClient } from "./Client.ts";

export interface MetricAlertDimension {
  /** Dimension name, e.g. `"ApiName"`. */
  name: string;
  /** @default "Include" */
  operator?: "Include" | "Exclude";
  /** Values to match; `["*"]` splits the alert per value. */
  values: string[];
}

export interface MetricAlertCriterion {
  /** Criterion name, unique within the alert. @default `metric<n>` */
  name?: string;
  /** Metric to evaluate, e.g. `"Transactions"` or `"Percentage CPU"`. */
  metricName: string;
  /** Metric namespace. @default the namespace of the scope's resource type */
  metricNamespace?: string;
  /** How data points in the window are combined. */
  aggregation: "Average" | "Count" | "Minimum" | "Maximum" | "Total";
  /**
   * Comparison. Static thresholds take `GreaterThan`, `GreaterThanOrEqual`,
   * `LessThan`, `LessThanOrEqual` or `Equals`; dynamic ones `GreaterThan`,
   * `LessThan` or `GreaterOrLessThan`.
   */
  operator: string;
  /** Static threshold. Give either this or `dynamic`. */
  threshold?: number;
  /** Dynamic threshold learned from the metric's history, instead of `threshold`. */
  dynamic?: {
    /** Lower sensitivity alerts on larger deviations only. */
    sensitivity: "Low" | "Medium" | "High";
    /** Lookback periods (of `windowSize`) evaluated. @default 4 */
    evaluationPeriods?: number;
    /** Violations among them that fire the alert. @default 4 */
    failingPeriods?: number;
  };
  /** Dimension filters. */
  dimensions?: MetricAlertDimension[];
  /** Accept a metric Azure doesn't know yet (custom metrics not yet emitted). @default false */
  skipMetricValidation?: boolean;
}

export interface MetricAlertProps {
  /** Resource group to create the alert rule in. Changing it replaces the rule. */
  resourceGroup: string;
  /** Rule name. Generated when omitted. Changing it replaces the rule. */
  name?: string;
  /**
   * ARM IDs of the monitored resources. Several resources need the same
   * type and region (`targetResourceType` / `targetResourceRegion`); a
   * resource group or subscription ID monitors every resource of that type in it.
   */
  scopes: string[];
  /** Conditions, all of which must hold for the alert to fire. */
  criteria: MetricAlertCriterion[];
  /** Severity, 0 (critical) to 4 (verbose). @default 3 */
  severity?: 0 | 1 | 2 | 3 | 4;
  /** Description shown in the alert. */
  description?: string;
  /** @default true */
  enabled?: boolean;
  /** How often the rule is evaluated (ISO 8601). @default "PT5M" */
  evaluationFrequency?: string;
  /** Period of data each evaluation looks at (ISO 8601). @default "PT15M" */
  windowSize?: string;
  /** Resolve the alert automatically when the condition clears. @default true */
  autoMitigate?: boolean;
  /** Resource type of the scopes, required for several scopes, e.g. `"Microsoft.Storage/storageAccounts"`. */
  targetResourceType?: string;
  /** Region of the scopes, required for several scopes. */
  targetResourceRegion?: string;
  /** ARM IDs of the action groups to notify. */
  actionGroupIds?: string[];
  /** User tags. */
  tags?: Record<string, string>;
}

export interface MetricAlertAttributes {
  /** Name of the rule. */
  name: string;
  /** ARM ID of the rule. */
  metricAlertId: string;
  /** Resource group of the rule. */
  resourceGroup: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface MetricAlert extends Resource<
  "Azure.Monitor.MetricAlert",
  MetricAlertProps,
  MetricAlertAttributes,
  never,
  Providers
> {}

/**
 * A metric alert rule (`Microsoft.Insights/metricAlerts`): fires when a
 * platform or custom metric crosses a static or learned (dynamic) threshold,
 * and notifies action groups.
 *
 * ### Alerting on a metric
 * **Example:** Too many storage transactions
 * ```typescript
 * yield* Azure.Monitor.MetricAlert("busy-storage", {
 *   resourceGroup,
 *   scopes: [account.storageAccountId],
 *   severity: 2,
 *   criteria: [{ metricName: "Transactions", aggregation: "Total", operator: "GreaterThan", threshold: 10000 }],
 *   actionGroupIds: [oncall.actionGroupId],
 * });
 * ```
 *
 * @resource
 */
export const MetricAlert = Resource<MetricAlert>("Azure.Monitor.MetricAlert");

const alertName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 260 });

const getAlert = (resourceGroup: string, name: string) =>
  Effect.flatMap(monitorClient, (client) =>
    orUndefinedIfNotFound(azure("metricAlerts.get", () => client.metricAlerts.get(resourceGroup, name))),
  );

const SINGLE = "Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria";
const MULTIPLE = "Microsoft.Azure.Monitor.MultipleResourceMultipleMetricCriteria";

const toCriterion = (c: MetricAlertCriterion, index: number): MultiMetricCriteriaUnion => {
  const common = {
    name: c.name ?? `metric${index + 1}`,
    metricName: c.metricName,
    ...(c.metricNamespace ? { metricNamespace: c.metricNamespace } : {}),
    timeAggregation: c.aggregation,
    dimensions: (c.dimensions ?? []).map((d) => ({ name: d.name, operator: d.operator ?? "Include", values: d.values })),
    skipMetricValidation: c.skipMetricValidation ?? false,
  };
  return c.dynamic
    ? {
        ...common,
        criterionType: "DynamicThresholdCriterion",
        operator: c.operator,
        alertSensitivity: c.dynamic.sensitivity,
        failingPeriods: {
          numberOfEvaluationPeriods: c.dynamic.evaluationPeriods ?? 4,
          minFailingPeriodsToAlert: c.dynamic.failingPeriods ?? 4,
        },
      }
    : { ...common, criterionType: "StaticThresholdCriterion", operator: c.operator, threshold: c.threshold ?? 0 };
};

const lower = (value: string | undefined) => (value ?? "").toLowerCase();

/** The rule as compared: normalized casing, ordering and Azure-filled defaults. */
const view = (a: MetricAlertResource, news: MetricAlertProps) => {
  const criteria = ((a.criteria as { allOf?: MultiMetricCriteriaUnion[] }).allOf ?? []).map((c) => {
    const any = c as MultiMetricCriteriaUnion & Record<string, any>;
    return {
      name: any.name,
      metric: lower(any.metricName),
      namespace: news.criteria.some((n) => n.metricNamespace) ? lower(any.metricNamespace) : "",
      aggregation: lower(any.timeAggregation),
      type: any.criterionType,
      operator: any.operator,
      threshold: any.threshold ?? null,
      sensitivity: any.alertSensitivity ?? null,
      periods: any.failingPeriods
        ? [any.failingPeriods.numberOfEvaluationPeriods, any.failingPeriods.minFailingPeriodsToAlert]
        : null,
      dimensions: (any.dimensions ?? [])
        .map((d: { name: string; operator: string; values: string[] }) => `${lower(d.name)}:${d.operator}:${[...d.values].sort().join(",")}`)
        .sort(),
      skip: any.skipMetricValidation ?? false,
    };
  });
  return {
    type: (a.criteria as { odataType: string }).odataType,
    criteria,
    severity: a.severity,
    enabled: a.enabled,
    scopes: a.scopes.map(lower).sort(),
    evaluationFrequency: a.evaluationFrequency,
    windowSize: a.windowSize,
    autoMitigate: a.autoMitigate ?? true,
    description: a.description ?? "",
    targetResourceType: news.targetResourceType ? lower(a.targetResourceType) : "",
    targetResourceRegion: news.targetResourceRegion ? lower(a.targetResourceRegion).replace(/\s/g, "") : "",
    actions: (a.actions ?? []).map((x) => lower(x.actionGroupId)).sort(),
  };
};

const desiredAlert = (news: MetricAlertProps, tags: Record<string, string>): MetricAlertResource => {
  const dynamic = news.criteria.some((c) => c.dynamic);
  return {
    location: "global",
    tags,
    description: news.description ?? "",
    severity: news.severity ?? 3,
    enabled: news.enabled ?? true,
    scopes: news.scopes,
    evaluationFrequency: news.evaluationFrequency ?? "PT5M",
    windowSize: news.windowSize ?? "PT15M",
    autoMitigate: news.autoMitigate ?? true,
    ...(news.targetResourceType ? { targetResourceType: news.targetResourceType } : {}),
    ...(news.targetResourceRegion ? { targetResourceRegion: news.targetResourceRegion } : {}),
    // Dynamic thresholds and several scopes need the multi-resource criteria type.
    criteria: {
      odataType: news.scopes.length === 1 && !dynamic ? SINGLE : MULTIPLE,
      allOf: news.criteria.map(toCriterion),
    } as MetricAlertResource["criteria"],
    actions: (news.actionGroupIds ?? []).map((actionGroupId) => ({ actionGroupId, webHookProperties: {} })),
  };
};

const toAttrs = (resourceGroup: string, name: string, a: MetricAlertResource): MetricAlertAttributes => ({
  name,
  metricAlertId: a.id!,
  resourceGroup,
  tags: userTags(a.tags),
});

export const MetricAlertProvider = () =>
  Provider.succeed(MetricAlert, {
    stables: ["name", "metricAlertId", "resourceGroup"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds);
    }),

    list: () =>
      listOwned("Microsoft.Insights/metricAlerts", (r) =>
        getAlert(r.resourceGroup, r.name).pipe(Effect.map((a) => a && toAttrs(r.resourceGroup, r.name, a))),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* alertName(id, olds.name));
      const observed = yield* getAlert(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Insights");
      const client = yield* monitorClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* alertName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const desired = desiredAlert(news, tags);

      const observed = yield* getAlert(resourceGroup, name);
      const inSync =
        observed !== undefined &&
        JSON.stringify(view(observed, news)) === JSON.stringify(view(desired, news)) &&
        !tagsDiffer(observed.tags, tags);
      if (inSync) return toAttrs(resourceGroup, name, observed);

      const alert = yield* azure("metricAlerts.createOrUpdate", () =>
        client.metricAlerts.createOrUpdate(resourceGroup, name, desired),
      );
      return toAttrs(resourceGroup, name, alert);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* monitorClient;
      yield* ignoreNotFound(
        azure("metricAlerts.delete", () => client.metricAlerts.delete(output.resourceGroup, output.name)),
      );
    }),
  });
