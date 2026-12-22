import type { FleetManagedNamespace as SdkNamespace } from "@azure/arm-containerservicefleet";
import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import {
  azure,
  desiredTags,
  ignoreNotFound,
  isOwned,
  orUndefinedIfNotFound,
  sameName,
  tagsDiffer,
  userTags,
} from "../Arm.ts";
import { listOwned } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { fleetClient } from "./Client.ts";
import { canonical, retryBusy } from "./internal.ts";

type PolicyRule = "AllowAll" | "DenyAll" | "AllowSameNamespace";

export interface ManagedNamespaceProps {
  /** Resource group of the fleet. Changing it replaces the namespace. */
  resourceGroup: string;
  /** Name of the fleet, which must have a hub. Changing it replaces the namespace. */
  fleet: string;
  /**
   * Kubernetes namespace name: lowercase letters, digits and hyphens, at
   * most 63 characters. Changing it replaces the namespace.
   */
  name: string;
  /** Kubernetes labels of the namespace. */
  labels?: Record<string, string>;
  /** Kubernetes annotations of the namespace. */
  annotations?: Record<string, string>;
  /** Default resource quota of the namespace, e.g. `{ cpuRequest: "2", memoryLimit: "4Gi" }`. */
  defaultResourceQuota?: { cpuRequest?: string; cpuLimit?: string; memoryRequest?: string; memoryLimit?: string };
  /** Default network policy for traffic into and out of the namespace. */
  defaultNetworkPolicy?: { ingress?: PolicyRule; egress?: PolicyRule };
  /** Take over an existing namespace of the same name: `Never`, `IfIdentical` or `Always`. @default "Never" */
  adoptionPolicy?: "Never" | "IfIdentical" | "Always";
  /** On delete, `Keep` the Kubernetes namespace on member clusters or `Delete` it. @default "Keep" */
  deletePolicy?: "Keep" | "Delete";
  /** User tags. */
  tags?: Record<string, string>;
}

export interface ManagedNamespaceAttributes {
  /** Name of the namespace. */
  name: string;
  /** ARM ID of the managed namespace. */
  namespaceId: string;
  /** Resource group of the fleet. */
  resourceGroup: string;
  /** Name of the fleet. */
  fleet: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface ManagedNamespace extends Resource<
  "Azure.ContainerServiceFleet.ManagedNamespace",
  ManagedNamespaceProps,
  ManagedNamespaceAttributes,
  never,
  Providers
> {}

/**
 * A Kubernetes namespace managed by a fleet's hub
 * (`Microsoft.ContainerService/fleets/managedNamespaces`), with labels,
 * a default quota and network policy, placed on member clusters.
 * Requires a fleet with a `hubProfile`.
 *
 * ### Team Namespace
 * **Example:** Quota-limited namespace that denies outside ingress
 * ```typescript
 * yield* Azure.ContainerServiceFleet.ManagedNamespace("team-a", {
 *   resourceGroup: fleet.resourceGroup,
 *   fleet: fleet.fleetName,
 *   name: "team-a",
 *   defaultResourceQuota: { cpuRequest: "4", memoryRequest: "8Gi" },
 *   defaultNetworkPolicy: { ingress: "AllowSameNamespace", egress: "AllowAll" },
 * });
 * ```
 *
 * @resource
 */
export const ManagedNamespace = Resource<ManagedNamespace>("Azure.ContainerServiceFleet.ManagedNamespace");

const getNamespace = (resourceGroup: string, fleet: string, name: string) =>
  Effect.flatMap(fleetClient, (client) =>
    orUndefinedIfNotFound(
      azure("fleetManagedNamespaces.get", () => client.fleetManagedNamespaces.get(resourceGroup, fleet, name)),
    ),
  );

const view = (n: Pick<SdkNamespace, "managedNamespaceProperties" | "adoptionPolicy" | "deletePolicy">) =>
  canonical({
    labels: n.managedNamespaceProperties?.labels ?? {},
    annotations: n.managedNamespaceProperties?.annotations ?? {},
    quota: n.managedNamespaceProperties?.defaultResourceQuota ?? {},
    network: n.managedNamespaceProperties?.defaultNetworkPolicy ?? {},
    adoption: n.adoptionPolicy ?? "Never",
    delete: n.deletePolicy ?? "Keep",
  });

const toAttrs = (resourceGroup: string, fleet: string, name: string, n: SdkNamespace): ManagedNamespaceAttributes => ({
  name,
  namespaceId: n.id!,
  resourceGroup,
  fleet,
  tags: userTags(n.tags),
});

export const ManagedNamespaceProvider = () =>
  Provider.succeed(ManagedNamespace, {
    stables: ["name", "namespaceId", "resourceGroup", "fleet"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      for (const [key, current] of [
        ["name", output.name],
        ["resourceGroup", output.resourceGroup],
        ["fleet", output.fleet],
      ] as const) {
        if (n[key] === undefined) continue;
        if (!isResolved(n[key]) || !sameName(n[key] as string, current))
          return { action: "replace", deleteFirst: true } as const;
      }
      return undefined;
    }),

    list: () =>
      listOwned("Microsoft.ContainerService/fleets/managedNamespaces", (r) =>
        Effect.map(getNamespace(r.resourceGroup, r.parents[0]!, r.name), (n) =>
          n === undefined ? undefined : toAttrs(r.resourceGroup, r.parents[0]!, r.name, n),
        ),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const fleet = output?.fleet ?? olds.fleet;
      const name = output?.name ?? olds.name;
      const observed = yield* getNamespace(resourceGroup, fleet, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, fleet, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news }) {
      const client = yield* fleetClient;
      const { resourceGroup, fleet, name } = news;
      const tags = yield* desiredTags(id, news.tags);
      const desired: Pick<SdkNamespace, "managedNamespaceProperties" | "adoptionPolicy" | "deletePolicy"> = {
        managedNamespaceProperties: {
          labels: news.labels,
          annotations: news.annotations,
          defaultResourceQuota: news.defaultResourceQuota,
          defaultNetworkPolicy: news.defaultNetworkPolicy,
        },
        adoptionPolicy: news.adoptionPolicy ?? "Never",
        deletePolicy: news.deletePolicy ?? "Keep",
      };
      const observed = yield* getNamespace(resourceGroup, fleet, name);
      if (observed !== undefined && view(observed) === view(desired) && !tagsDiffer(observed.tags, tags)) {
        return toAttrs(resourceGroup, fleet, name, observed);
      }
      const location =
        observed?.location ??
        (yield* azure("fleets.get", () => client.fleets.get(resourceGroup, fleet))).location;
      const written = yield* azure("fleetManagedNamespaces.createOrUpdate", () =>
        client.fleetManagedNamespaces.createOrUpdate(resourceGroup, fleet, name, { location, tags, ...desired }),
      ).pipe(retryBusy);
      return toAttrs(resourceGroup, fleet, name, written);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* fleetClient;
      yield* ignoreNotFound(
        azure("fleetManagedNamespaces.delete", () =>
          client.fleetManagedNamespaces.delete(output.resourceGroup, output.fleet, output.name),
        ),
      ).pipe(retryBusy);
    }),
  });
