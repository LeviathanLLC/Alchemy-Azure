import type { GenericResource } from "@azure/arm-resources";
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
import { resourcesClient } from "../Clients.ts";
import { azureEnvironment } from "../Environment.ts";
import { armDiff } from "../internal/Diff.ts";
import { listOwned } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { covers } from "./internal/Covers.ts";

/** A recording rule (`record`) or an alert rule (`alert`), evaluated with PromQL. */
export interface PrometheusRule {
  /** Name of the series a recording rule writes. Give this or `alert`. */
  record?: string;
  /** Name of an alert rule. Give this or `record`. */
  alert?: string;
  /** PromQL expression. */
  expression: string;
  /** @default true */
  enabled?: boolean;
  /** Labels added to the series or alert. */
  labels?: Record<string, string>;
  /** Alert annotations, such as `summary` and `description`. */
  annotations?: Record<string, string>;
  /** Alert severity, 0 (critical) to 4 (verbose). */
  severity?: number;
  /** How long the expression must hold before the alert fires, ISO 8601 (`"PT5M"`). */
  for?: string;
  /** Action groups to notify when an alert fires. */
  actions?: Array<{ actionGroupId: string; actionProperties?: Record<string, string> }>;
  /** Resolve fired alerts automatically. */
  resolveConfiguration?: { autoResolved?: boolean; timeToResolve?: string };
}

export interface PrometheusRuleGroupProps {
  /** Resource group to create the rule group in. Changing it replaces it. */
  resourceGroup: string;
  /** Name of the rule group. Generated when omitted. Changing it replaces it. */
  name?: string;
  /**
   * Location of the rule group: the Azure Monitor workspace's. Changing it replaces it.
   * @default the resource group's location
   */
  location?: string;
  /** ARM IDs the rules apply to: one Azure Monitor workspace, optionally followed by an AKS cluster. */
  scopes: string[];
  /** Limit the rules to series from this cluster (the `cluster` label). */
  clusterName?: string;
  /** Description. */
  description?: string;
  /** @default true */
  enabled?: boolean;
  /** How often the rules are evaluated, ISO 8601 (`"PT1M"` to `"PT15M"`). @default "PT1M" */
  interval?: string;
  /** The rules. */
  rules: PrometheusRule[];
  /** User tags. */
  tags?: Record<string, string>;
}

export interface PrometheusRuleGroupAttributes {
  /** Name of the rule group. */
  name: string;
  /** ARM ID of the rule group. */
  ruleGroupId: string;
  /** Resource group of the rule group. */
  resourceGroup: string;
  /** Location of the rule group. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface PrometheusRuleGroup extends Resource<
  "Azure.Monitor.PrometheusRuleGroup",
  PrometheusRuleGroupProps,
  PrometheusRuleGroupAttributes,
  never,
  Providers
> {}

/**
 * A group of Prometheus recording and alert rules
 * (`Microsoft.AlertsManagement/prometheusRuleGroups`), evaluated by Azure
 * Monitor against an Azure Monitor workspace's metrics, e.g. an AKS
 * cluster's Managed Prometheus metrics.
 *
 * ### Alerting on a Cluster
 * **Example:** Alert when a pod restarts repeatedly
 * ```typescript
 * yield* Azure.Monitor.PrometheusRuleGroup("pod-alerts", {
 *   resourceGroup,
 *   scopes: [prometheus.workspaceId, cluster.clusterId],
 *   clusterName: cluster.clusterName,
 *   rules: [
 *     {
 *       alert: "KubePodCrashLooping",
 *       expression: 'max_over_time(kube_pod_container_status_waiting_reason{reason="CrashLoopBackOff"}[5m]) >= 1',
 *       for: "PT15M",
 *       severity: 3,
 *       actions: [{ actionGroupId: oncall.actionGroupId }],
 *       resolveConfiguration: { autoResolved: true, timeToResolve: "PT10M" },
 *     },
 *   ],
 * });
 * ```
 *
 * @resource
 */
export const PrometheusRuleGroup = Resource<PrometheusRuleGroup>("Azure.Monitor.PrometheusRuleGroup");

/**
 * No GA `@azure/arm-*` client covers Prometheus rule groups
 * (`@azure/arm-alertsmanagement` is beta-only), so they go through the
 * generic ARM resource API at the current GA version.
 */
const API_VERSION = "2023-03-01";

const groupName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 260 });

const ruleGroupId = (subscriptionId: string, resourceGroup: string, name: string) =>
  `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}/providers/Microsoft.AlertsManagement/prometheusRuleGroups/${name}`;

/** The by-ID operations put their own `/` before the ID. */
const byId = (id: string) => id.replace(/^\/+/, "");

const getGroup = (resourceGroup: string, name: string) =>
  Effect.gen(function* () {
    const { subscriptionId } = yield* azureEnvironment;
    const client = yield* resourcesClient;
    return yield* orUndefinedIfNotFound(
      azure("prometheusRuleGroups.get", () =>
        client.resources.getById(byId(ruleGroupId(subscriptionId, resourceGroup, name)), API_VERSION),
      ),
    );
  });

/** The rule group body this resource manages. */
const spec = (p: PrometheusRuleGroupProps) => ({
  scopes: p.scopes,
  ...(p.clusterName !== undefined ? { clusterName: p.clusterName } : {}),
  ...(p.description !== undefined ? { description: p.description } : {}),
  enabled: p.enabled ?? true,
  interval: p.interval ?? "PT1M",
  rules: p.rules.map((rule) => ({ ...rule, enabled: rule.enabled ?? true })),
});

const toAttrs = (resourceGroup: string, name: string, g: GenericResource): PrometheusRuleGroupAttributes => ({
  name,
  ruleGroupId: g.id!,
  resourceGroup,
  location: g.location ?? "",
  tags: userTags(g.tags),
});

export const PrometheusRuleGroupProvider = () =>
  Provider.succeed(PrometheusRuleGroup, {
    stables: ["name", "ruleGroupId", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds);
    }),

    list: () =>
      listOwned("Microsoft.AlertsManagement/prometheusRuleGroups", (r) =>
        getGroup(r.resourceGroup, r.name).pipe(Effect.map((g) => g && toAttrs(r.resourceGroup, r.name, g))),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* groupName(id, olds.name));
      const observed = yield* getGroup(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, olds, output }) {
      yield* ensureRegistered("Microsoft.AlertsManagement");
      const { subscriptionId } = yield* azureEnvironment;
      const client = yield* resourcesClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* groupName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const desired = spec(news);

      let observed = yield* getGroup(resourceGroup, name);
      const inSync =
        observed !== undefined &&
        covers(observed.properties, desired) &&
        (olds === undefined || JSON.stringify(spec(olds)) === JSON.stringify(desired)) &&
        !tagsDiffer(observed.tags, tags);
      if (!inSync) {
        const location = yield* resolveLocation(resourceGroup, news.location, observed?.location ?? output?.location);
        observed = yield* azure("prometheusRuleGroups.createOrUpdate", () =>
          client.resources.createOrUpdateById(byId(ruleGroupId(subscriptionId, resourceGroup, name)), API_VERSION, {
            location,
            tags,
            properties: desired,
          }),
        );
      }
      return toAttrs(resourceGroup, name, observed!);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* resourcesClient;
      yield* ignoreNotFound(
        azure("prometheusRuleGroups.delete", () => client.resources.deleteById(byId(output.ruleGroupId), API_VERSION)),
      );
    }),
  });
