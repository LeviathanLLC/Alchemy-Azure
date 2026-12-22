import type { DataCollectionRuleAssociationProxyOnlyResource } from "@azure/arm-monitor";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ensureRegistered, ignoreNotFound, orUndefinedIfNotFound, physicalName, sameName } from "../Arm.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { monitorClient } from "./Client.ts";

export interface DataCollectionRuleAssociationProps {
  /**
   * ARM ID of the resource the rule or endpoint applies to: an AKS cluster,
   * a virtual machine or scale set, an Arc-enabled server. Changing it
   * replaces the association.
   */
  resourceId: string;
  /**
   * Name of the association. An endpoint association must be named
   * `configurationAccessEndpoint` (the default when `dataCollectionEndpointId`
   * is set). Generated otherwise. Changing it replaces the association.
   */
  name?: string;
  /** ARM ID of the data collection rule to apply. Give this or `dataCollectionEndpointId`. */
  dataCollectionRuleId?: string;
  /** ARM ID of the data collection endpoint the resource's agents use. Give this or `dataCollectionRuleId`. */
  dataCollectionEndpointId?: string;
  /** Description. */
  description?: string;
}

export interface DataCollectionRuleAssociationAttributes {
  /** Name of the association. */
  name: string;
  /** ARM ID of the association. */
  associationId: string;
  /** ARM ID of the associated resource. */
  resourceId: string;
}

export interface DataCollectionRuleAssociation extends Resource<
  "Azure.Monitor.DataCollectionRuleAssociation",
  DataCollectionRuleAssociationProps,
  DataCollectionRuleAssociationAttributes,
  never,
  Providers
> {}

/**
 * Applies a data collection rule, or a data collection endpoint, to a
 * resource (`Microsoft.Insights/dataCollectionRuleAssociations`), e.g. the
 * Container Insights or Managed Prometheus rule to an AKS cluster. See
 * `Azure.Monitor.DataCollectionRule` and `Azure.Monitor.AzureMonitorWorkspace`
 * for the full AKS wiring.
 *
 * Associations carry no tags, so an existing association with the same name
 * on the same resource is adopted silently.
 *
 * ### Associating a Rule with a Cluster
 * **Example:** Container Insights rule on an AKS cluster
 * ```typescript
 * yield* Azure.Monitor.DataCollectionRuleAssociation("ci-dcra", {
 *   resourceId: cluster.clusterId,
 *   name: "ContainerInsightsExtension",
 *   dataCollectionRuleId: rule.ruleId,
 * });
 * ```
 *
 * @resource
 */
export const DataCollectionRuleAssociation = Resource<DataCollectionRuleAssociation>(
  "Azure.Monitor.DataCollectionRuleAssociation",
);

const ENDPOINT_ASSOCIATION = "configurationAccessEndpoint";

const associationName = (id: string, props: { name?: string; dataCollectionEndpointId?: string }) =>
  props.name === undefined && props.dataCollectionEndpointId !== undefined
    ? Effect.succeed(ENDPOINT_ASSOCIATION)
    : physicalName(id, props.name, { maxLength: 64 });

/** The SDK puts the resource URI after a `/` of its own. */
const uri = (armId: string) => armId.replace(/^\/+/, "");

const getAssociation = (resourceId: string, name: string) =>
  Effect.flatMap(monitorClient, (client) =>
    orUndefinedIfNotFound(
      azure("dataCollectionRuleAssociations.get", () => client.dataCollectionRuleAssociations.get(uri(resourceId), name)),
    ),
  );

const lower = (value: string | undefined) => (value ?? "").toLowerCase();

const toAttrs = (
  resourceId: string,
  name: string,
  a: DataCollectionRuleAssociationProxyOnlyResource,
): DataCollectionRuleAssociationAttributes => ({
  name,
  associationId: a.id ?? `${resourceId}/providers/Microsoft.Insights/dataCollectionRuleAssociations/${name}`,
  resourceId,
});

export const DataCollectionRuleAssociationProvider = () =>
  Provider.succeed(DataCollectionRuleAssociation, {
    stables: ["name", "associationId", "resourceId"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      const pinned = typeof n.name === "string";
      for (const [key, current] of [
        ["name", output.name],
        ["resourceId", output.resourceId],
      ] as const) {
        if (n[key] === undefined) continue;
        if (!isResolved(n[key]) || !sameName(n[key] as string, current))
          return { action: "replace", deleteFirst: pinned } as const;
      }
      return undefined;
    }),

    // Untagged extension resource: deleted with its target, nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceId = output?.resourceId ?? olds.resourceId;
      const name = output?.name ?? (yield* associationName(id, olds));
      const observed = yield* getAssociation(resourceId, name);
      return observed === undefined ? undefined : toAttrs(resourceId, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Insights");
      const client = yield* monitorClient;
      const { resourceId } = news;
      const name = output?.name ?? (yield* associationName(id, news));
      const desired = {
        ...(news.dataCollectionRuleId ? { dataCollectionRuleId: news.dataCollectionRuleId } : {}),
        ...(news.dataCollectionEndpointId ? { dataCollectionEndpointId: news.dataCollectionEndpointId } : {}),
        ...(news.description !== undefined ? { description: news.description } : {}),
      };

      const observed = yield* getAssociation(resourceId, name);
      const inSync =
        observed !== undefined &&
        lower(observed.dataCollectionRuleId) === lower(news.dataCollectionRuleId) &&
        lower(observed.dataCollectionEndpointId) === lower(news.dataCollectionEndpointId) &&
        (observed.description ?? "") === (news.description ?? "");
      if (inSync) return toAttrs(resourceId, name, observed);

      const association = yield* azure("dataCollectionRuleAssociations.create", () =>
        client.dataCollectionRuleAssociations.create(uri(resourceId), name, { body: desired }),
      );
      return toAttrs(resourceId, name, association);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* monitorClient;
      yield* ignoreNotFound(
        azure("dataCollectionRuleAssociations.delete", () =>
          client.dataCollectionRuleAssociations.delete(uri(output.resourceId), output.name),
        ),
      );
    }),
  });
