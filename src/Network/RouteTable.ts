import type { RouteTable as SdkRouteTable } from "@azure/arm-network";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import {
  azure,
  desiredTags,
  ensureRegistered,
  hasCode,
  ignoreNotFound,
  isOwned,
  orUndefinedIfNotFound,
  physicalName,
  resolveLocation,
  retryWhile,
  tagsDiffer,
  userTags,
} from "../Arm.ts";
import { armDiff } from "../internal/Diff.ts";
import { listOwned } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { networkClient } from "./Client.ts";

export interface RouteProps {
  /** Unique name of the route within the table. */
  name: string;
  /** Destination CIDR (`"0.0.0.0/0"`) or service tag (`"AzureCloud"`). */
  addressPrefix: string;
  /** Where matching traffic goes. */
  nextHopType: "VirtualAppliance" | "VirtualNetworkGateway" | "VnetLocal" | "Internet" | "None";
  /** Next hop IP (a firewall or appliance), required for `VirtualAppliance`. */
  nextHopIpAddress?: string;
}

export interface RouteTableProps {
  /** Resource group to create the table in. Changing it replaces the table. */
  resourceGroup: string;
  /** Name of the table. Generated when omitted. Changing it replaces the table. */
  name?: string;
  /**
   * Location of the table: the same as the subnets that use it. Changing it replaces the table.
   * @default the resource group's location
   */
  location?: string;
  /** User-defined routes. The table owns the full list. */
  routes?: RouteProps[];
  /** Ignore routes learned from virtual network gateways (BGP). @default false */
  disableBgpRoutePropagation?: boolean;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface RouteTableAttributes {
  /** Name of the table. */
  name: string;
  /** ARM ID of the table: pass it as a subnet's `routeTableId`. */
  routeTableId: string;
  /** Resource group of the table. */
  resourceGroup: string;
  /** Location of the table. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface RouteTable extends Resource<
  "Azure.Network.RouteTable",
  RouteTableProps,
  RouteTableAttributes,
  never,
  Providers
> {}

/**
 * A route table (`Microsoft.Network/routeTables`): user-defined routes for
 * the subnets that use it, e.g. sending all egress through a firewall.
 *
 * ### Forcing Egress Through an Appliance
 * **Example:** Default route to a network virtual appliance
 * ```typescript
 * const routes = yield* Azure.Network.RouteTable("egress", {
 *   resourceGroup,
 *   routes: [
 *     { name: "default", addressPrefix: "0.0.0.0/0", nextHopType: "VirtualAppliance", nextHopIpAddress: "10.0.1.4" },
 *   ],
 * });
 * yield* Azure.Network.Subnet("workloads", {
 *   resourceGroup,
 *   virtualNetwork: vnet.virtualNetworkName,
 *   addressPrefix: "10.0.2.0/24",
 *   routeTableId: routes.routeTableId,
 * });
 * ```
 *
 * @resource
 */
export const RouteTable = Resource<RouteTable>("Azure.Network.RouteTable");

const tableName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 80 });

const getTable = (resourceGroup: string, name: string) =>
  Effect.flatMap(networkClient, (client) =>
    orUndefinedIfNotFound(azure("routeTables.get", () => client.routeTables.get(resourceGroup, name))),
  );

const routesView = (routes: Array<{ name?: string; addressPrefix?: string; nextHopType?: string; nextHopIpAddress?: string }>) =>
  JSON.stringify(
    routes
      .map((r) => ({
        name: (r.name ?? "").toLowerCase(),
        addressPrefix: r.addressPrefix ?? "",
        nextHopType: r.nextHopType ?? "",
        nextHopIpAddress: r.nextHopIpAddress ?? null,
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  );

const toAttrs = (resourceGroup: string, name: string, t: SdkRouteTable): RouteTableAttributes => ({
  name,
  routeTableId: t.id!,
  resourceGroup,
  location: t.location ?? "",
  tags: userTags(t.tags),
});

/** A table in use by a subnet that's being detached can't be deleted yet. */
const retryInUse = retryWhile(hasCode("InUseRouteTableCannotBeDeleted", "AnotherOperationInProgress", "RetryableError"), {
  times: 18,
  spacing: "10 seconds",
});

export const RouteTableProvider = () =>
  Provider.succeed(RouteTable, {
    stables: ["name", "routeTableId", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds);
    }),

    list: () =>
      listOwned("Microsoft.Network/routeTables", (r) =>
        getTable(r.resourceGroup, r.name).pipe(Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o))),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* tableName(id, olds.name));
      const observed = yield* getTable(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Network");
      const client = yield* networkClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* tableName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const routes = news.routes ?? [];
      const disableBgpRoutePropagation = news.disableBgpRoutePropagation ?? false;

      let observed = yield* getTable(resourceGroup, name);
      if (
        observed === undefined ||
        routesView(observed.routes ?? []) !== routesView(routes) ||
        (observed.disableBgpRoutePropagation ?? false) !== disableBgpRoutePropagation
      ) {
        const location = yield* resolveLocation(resourceGroup, news.location, observed?.location ?? output?.location);
        observed = yield* azure("routeTables.createOrUpdate", () =>
          client.routeTables.createOrUpdate(resourceGroup, name, {
            location,
            tags,
            disableBgpRoutePropagation,
            routes: routes.map((r) => ({
              name: r.name,
              addressPrefix: r.addressPrefix,
              nextHopType: r.nextHopType,
              nextHopIpAddress: r.nextHopIpAddress,
            })),
          }),
        );
      } else if (tagsDiffer(observed.tags, tags)) {
        observed = yield* azure("routeTables.updateTags", () =>
          client.routeTables.updateTags(resourceGroup, name, { tags }),
        );
      }
      return toAttrs(resourceGroup, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* networkClient;
      yield* ignoreNotFound(
        azure("routeTables.delete", () => client.routeTables.delete(output.resourceGroup, output.name)),
      ).pipe(retryInUse);
    }),
  });
