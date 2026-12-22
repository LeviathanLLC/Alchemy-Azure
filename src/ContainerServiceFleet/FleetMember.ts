import type { FleetMember as SdkFleetMember } from "@azure/arm-containerservicefleet";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, orUndefinedIfNotFound, sameName } from "../Arm.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { fleetClient } from "./Client.ts";
import { canonical, fleetChildName, retryBusy } from "./internal.ts";

export interface FleetMemberProps {
  /** Resource group of the fleet. Changing it replaces the member. */
  resourceGroup: string;
  /** Name of the fleet. Changing it replaces the member. */
  fleet: string;
  /** ARM ID of the AKS cluster that joins the fleet. Changing it replaces the member. */
  clusterId: string;
  /**
   * Name of the member: lowercase letters, digits and hyphens, at most 50
   * characters. Generated when omitted. Changing it replaces the member.
   */
  name?: string;
  /** Update group the cluster belongs to, referenced by `UpdateStrategy` stages. */
  group?: string;
  /** Labels of the member, matched by label selectors in update strategies. */
  labels?: Record<string, string>;
}

export interface FleetMemberAttributes {
  /** Name of the member. */
  name: string;
  /** ARM ID of the member. */
  memberId: string;
  /** Resource group of the fleet. */
  resourceGroup: string;
  /** Name of the fleet. */
  fleet: string;
  /** ARM ID of the member cluster. */
  clusterId: string;
  /** Update group of the member, if any. */
  group: string | undefined;
}

export interface FleetMember extends Resource<
  "Azure.ContainerServiceFleet.FleetMember",
  FleetMemberProps,
  FleetMemberAttributes,
  never,
  Providers
> {}

/**
 * An AKS cluster joined to a fleet (`Microsoft.ContainerService/fleets/members`).
 * Deleting the member removes the cluster from the fleet; the cluster itself stays.
 *
 * ### Joining a Fleet
 * **Example:** A canary cluster, upgraded before the rest
 * ```typescript
 * yield* Azure.ContainerServiceFleet.FleetMember("canary", {
 *   resourceGroup: fleet.resourceGroup,
 *   fleet: fleet.fleetName,
 *   clusterId: cluster.clusterId,
 *   group: "canary",
 * });
 * ```
 *
 * @resource
 */
export const FleetMember = Resource<FleetMember>("Azure.ContainerServiceFleet.FleetMember");

const memberName = (id: string, name: string | undefined) => fleetChildName(id, name, 50);

const getMember = (resourceGroup: string, fleet: string, name: string) =>
  Effect.flatMap(fleetClient, (client) =>
    orUndefinedIfNotFound(azure("fleetMembers.get", () => client.fleetMembers.get(resourceGroup, fleet, name))),
  );

const toAttrs = (resourceGroup: string, fleet: string, name: string, m: SdkFleetMember): FleetMemberAttributes => ({
  name,
  memberId: m.id!,
  resourceGroup,
  fleet,
  clusterId: m.properties?.clusterResourceId ?? "",
  group: m.properties?.group || undefined,
});

/** Labels Fleet Manager sets on members itself (`fleet.azure.com/location`, ...). */
const isSystemLabel = (key: string) => /(^|\.)azure\.com\//.test(key);

const userLabels = (labels: Record<string, string> | undefined) =>
  Object.fromEntries(Object.entries(labels ?? {}).filter(([key]) => !isSystemLabel(key)));

/** The mutable part of a member, normalized for comparison. */
const memberView = (group: string | undefined, labels: Record<string, string> | undefined) =>
  canonical({ group: group || null, labels: userLabels(labels) });

export const FleetMemberProvider = () =>
  Provider.succeed(FleetMember, {
    stables: ["name", "memberId", "resourceGroup", "fleet", "clusterId"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      const pinned = typeof n.name === "string";
      for (const [key, current] of [
        ["name", output.name],
        ["resourceGroup", output.resourceGroup],
        ["fleet", output.fleet],
        ["clusterId", output.clusterId],
      ] as const) {
        if (n[key] === undefined) continue;
        if (!isResolved(n[key]) || !sameName(n[key] as string, current))
          return { action: "replace", deleteFirst: pinned } as const;
      }
      return undefined;
    }),

    // Untagged child of the fleet: deleted with it, nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const fleet = output?.fleet ?? olds.fleet;
      const name = output?.name ?? (yield* memberName(id, olds.name));
      const observed = yield* getMember(resourceGroup, fleet, name);
      return observed === undefined ? undefined : toAttrs(resourceGroup, fleet, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* fleetClient;
      const { resourceGroup, fleet } = news;
      const name = news.name ?? output?.name ?? (yield* memberName(id, undefined));
      const observed = yield* getMember(resourceGroup, fleet, name);
      if (observed === undefined) {
        const created = yield* azure("fleetMembers.create", () =>
          client.fleetMembers.create(resourceGroup, fleet, name, {
            properties: { clusterResourceId: news.clusterId, group: news.group, labels: news.labels },
          }),
        ).pipe(retryBusy);
        return toAttrs(resourceGroup, fleet, name, created);
      }
      const current = memberView(observed.properties?.group, observed.properties?.labels);
      if (current === memberView(news.group, news.labels)) {
        return toAttrs(resourceGroup, fleet, name, observed);
      }
      const updated = yield* azure("fleetMembers.update", () =>
        client.fleetMembers.updateAsync(resourceGroup, fleet, name, {
          properties: {
            group: news.group ?? "",
            // Fleet Manager's own labels stay.
            labels: {
              ...Object.fromEntries(Object.entries(observed.properties?.labels ?? {}).filter(([k]) => isSystemLabel(k))),
              ...news.labels,
            },
          },
        }),
      ).pipe(retryBusy);
      return toAttrs(resourceGroup, fleet, name, updated);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* fleetClient;
      yield* ignoreNotFound(
        azure("fleetMembers.delete", () => client.fleetMembers.delete(output.resourceGroup, output.fleet, output.name)),
      ).pipe(retryBusy);
    }),
  });
