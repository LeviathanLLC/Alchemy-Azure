import type { ManagedNamespace as SdkManagedNamespace } from "@azure/arm-containerservice";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { resourcesClient } from "../Clients.ts";
import {
  azure,
  desiredTags,
  ignoreNotFound,
  isOwned,
  orUndefinedIfNotFound,
  physicalName,
  tagsDiffer,
  userTags,
} from "../Arm.ts";
import { armDiff } from "../internal/Diff.ts";
import { isAlchemyManaged, parseArmId } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { retryBusy } from "./AgentPool.ts";
import { containerServiceClient } from "./Client.ts";

export type NamespacePolicyRule = "AllowAll" | "AllowSameNamespace" | "DenyAll";

export interface ManagedNamespaceProps {
  /** Resource group of the cluster. Changing it replaces the namespace. */
  resourceGroup: string;
  /** Name of the cluster. Changing it replaces the namespace. */
  cluster: string;
  /** Kubernetes namespace name (lowercase, 1-63 characters). Generated when omitted. Changing it replaces the namespace. */
  name?: string;
  /** Kubernetes labels on the namespace. */
  labels?: Record<string, string>;
  /** Kubernetes annotations on the namespace. */
  annotations?: Record<string, string>;
  /**
   * Default resource quota. AKS requires all four values, CPU in millicores
   * and memory in mebibytes, e.g.
   * `{ cpuRequest: "2000m", cpuLimit: "4000m", memoryRequest: "4096Mi", memoryLimit: "8192Mi" }`.
   */
  defaultResourceQuota?: { cpuRequest: string; cpuLimit: string; memoryRequest: string; memoryLimit: string };
  /** Default network policy for traffic in and out of the namespace. */
  defaultNetworkPolicy?: { ingress?: NamespacePolicyRule; egress?: NamespacePolicyRule };
  /** Whether to take over a namespace that already exists in the cluster. @default "Never" */
  adoptionPolicy?: "Never" | "IfIdentical" | "Always";
  /** Whether deleting this resource deletes the Kubernetes namespace too. @default "Delete" */
  deletePolicy?: "Keep" | "Delete";
  /** Azure tags. */
  tags?: Record<string, string>;
}

export interface ManagedNamespaceAttributes {
  /** Kubernetes namespace name. */
  name: string;
  /** ARM ID of the managed namespace (scope for Azure RBAC role assignments on just this namespace). */
  namespaceId: string;
  /** Name of the cluster. */
  cluster: string;
  /** Resource group of the cluster. */
  resourceGroup: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface ManagedNamespace extends Resource<
  "Azure.ContainerService.ManagedNamespace",
  ManagedNamespaceProps,
  ManagedNamespaceAttributes,
  never,
  Providers
> {}

/**
 * A Kubernetes namespace managed through Azure
 * (`Microsoft.ContainerService/managedClusters/managedNamespaces`), with a
 * default resource quota and network policy. Its ARM ID is a scope for Azure
 * RBAC, so a team can be given access to one namespace only (with
 * `entra: { azureRbac: true }` on the cluster).
 *
 * ### Team Namespaces
 * **Example:** A namespace with quotas, writable by one group
 * ```typescript
 * const ns = yield* Azure.ContainerService.ManagedNamespace("team-a", {
 *   resourceGroup: cluster.resourceGroup,
 *   cluster: cluster.clusterName,
 *   name: "team-a",
 *   defaultResourceQuota: { cpuRequest: "4000m", cpuLimit: "8000m", memoryRequest: "8192Mi", memoryLimit: "16384Mi" },
 *   defaultNetworkPolicy: { ingress: "AllowSameNamespace", egress: "AllowAll" },
 * });
 * yield* Azure.Authorization.RoleAssignment("team-a-writer", {
 *   scope: ns.namespaceId,
 *   roleDefinitionId: Azure.Authorization.BuiltInRole.AzureKubernetesServiceRbacWriter,
 *   principalId: teamGroupObjectId,
 *   principalType: "Group",
 * });
 * ```
 *
 * @resource
 */
export const ManagedNamespace = Resource<ManagedNamespace>("Azure.ContainerService.ManagedNamespace");

const namespaceName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 63, lowercase: true, suffixLength: 6 });

const getNamespace = (resourceGroup: string, cluster: string, name: string) =>
  Effect.flatMap(containerServiceClient, (client) =>
    orUndefinedIfNotFound(azure("managedNamespaces.get", () => client.managedNamespaces.get(resourceGroup, cluster, name))),
  );

/** Labels and annotations AKS adds itself, ignored when comparing. */
const managedByAks = (key: string) => /(^|\.)kubernetes\.azure\.com\//.test(key) || key.startsWith("kubernetes.io/");

const entries = (record: Record<string, string> | undefined) =>
  Object.entries(record ?? {})
    .filter(([k]) => !managedByAks(k))
    .sort(([a], [b]) => a.localeCompare(b));

/** The namespace's settings, normalized for comparison. Quota and policy are compared only when set. */
export const namespaceView = (ns: Pick<SdkManagedNamespace, "properties">, news: ManagedNamespaceProps) => {
  const p = ns.properties ?? {};
  return JSON.stringify({
    labels: entries(p.labels),
    annotations: entries(p.annotations),
    quota:
      news.defaultResourceQuota === undefined
        ? null
        : Object.fromEntries(
            (["cpuRequest", "cpuLimit", "memoryRequest", "memoryLimit"] as const)
              .filter((k) => news.defaultResourceQuota?.[k] !== undefined)
              .map((k) => [k, p.defaultResourceQuota?.[k] ?? null]),
          ),
    policy:
      news.defaultNetworkPolicy === undefined
        ? null
        : Object.fromEntries(
            (["ingress", "egress"] as const)
              .filter((k) => news.defaultNetworkPolicy?.[k] !== undefined)
              .map((k) => [k, p.defaultNetworkPolicy?.[k] ?? null]),
          ),
    adoption: p.adoptionPolicy ?? "Never",
    delete: p.deletePolicy ?? "Keep",
  });
};

const desiredProperties = (news: ManagedNamespaceProps): SdkManagedNamespace["properties"] => ({
  labels: news.labels ?? {},
  annotations: news.annotations ?? {},
  ...(news.defaultResourceQuota !== undefined ? { defaultResourceQuota: news.defaultResourceQuota } : {}),
  ...(news.defaultNetworkPolicy !== undefined ? { defaultNetworkPolicy: news.defaultNetworkPolicy } : {}),
  adoptionPolicy: news.adoptionPolicy ?? "Never",
  deletePolicy: news.deletePolicy ?? "Delete",
});

const toAttrs = (resourceGroup: string, cluster: string, name: string, ns: SdkManagedNamespace): ManagedNamespaceAttributes => ({
  name,
  namespaceId: ns.id!,
  cluster,
  resourceGroup,
  tags: userTags(ns.tags),
});

export const ManagedNamespaceProvider = () =>
  Provider.succeed(ManagedNamespace, {
    stables: ["name", "namespaceId", "cluster", "resourceGroup"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, ["cluster"]);
    }),

    // Child resources aren't in ARM's resource list: walk the clusters.
    list: () =>
      Effect.gen(function* () {
        const resources = yield* resourcesClient;
        const client = yield* containerServiceClient;
        const clusters = yield* azure("resources.list", async () => {
          const ids: string[] = [];
          for await (const r of resources.resources.list({
            filter: "resourceType eq 'Microsoft.ContainerService/managedClusters'",
          })) {
            if (r.id) ids.push(r.id);
          }
          return ids;
        });
        const perCluster = yield* Effect.forEach(
          clusters.map(parseArmId),
          (c) =>
            azure("managedNamespaces.listByManagedCluster", async () => {
              const all: SdkManagedNamespace[] = [];
              for await (const ns of client.managedNamespaces.listByManagedCluster(c.resourceGroup, c.name)) all.push(ns);
              return all;
            }).pipe(
              Effect.map((all) =>
                all.filter((ns) => ns.name && isAlchemyManaged(ns.tags)).map((ns) => toAttrs(c.resourceGroup, c.name, ns.name!, ns)),
              ),
            ),
          { concurrency: 4 },
        );
        return perCluster.flat();
      }),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const cluster = output?.cluster ?? olds.cluster;
      const name = output?.name ?? (yield* namespaceName(id, olds.name));
      const observed = yield* getNamespace(resourceGroup, cluster, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, cluster, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* containerServiceClient;
      const { resourceGroup, cluster } = news;
      const name = news.name ?? output?.name ?? (yield* namespaceName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const properties = desiredProperties(news);

      const observed = yield* getNamespace(resourceGroup, cluster, name);
      if (observed !== undefined && namespaceView(observed, news) === namespaceView({ properties }, news)) {
        if (!tagsDiffer(observed.tags, tags)) return toAttrs(resourceGroup, cluster, name, observed);
        const updated = yield* azure("managedNamespaces.update", () =>
          client.managedNamespaces.update(resourceGroup, cluster, name, { tags }),
        ).pipe(retryBusy);
        return toAttrs(resourceGroup, cluster, name, updated);
      }
      // A namespace lives in its cluster's region.
      const location =
        observed?.location ??
        (yield* azure("managedClusters.get", () => client.managedClusters.get(resourceGroup, cluster))).location;
      const ns = yield* azure("managedNamespaces.createOrUpdate", () =>
        client.managedNamespaces.createOrUpdate(resourceGroup, cluster, name, {
          location,
          tags,
          properties: { ...observed?.properties, ...properties },
        }),
      ).pipe(retryBusy);
      return toAttrs(resourceGroup, cluster, name, ns);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* containerServiceClient;
      yield* ignoreNotFound(
        azure("managedNamespaces.delete", () =>
          client.managedNamespaces.delete(output.resourceGroup, output.cluster, output.name),
        ),
      ).pipe(retryBusy);
    }),
  });
