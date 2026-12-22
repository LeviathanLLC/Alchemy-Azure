import type { VirtualNetwork as SdkVirtualNetwork } from "@azure/arm-network";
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
import { armDiff } from "../internal/Diff.ts";
import type { Providers } from "../Providers.ts";
import { networkClient } from "./Client.ts";
import { listOwned } from "../internal/List.ts";

export interface VirtualNetworkProps {
  /** Resource group to create the network in. Changing it replaces the network. */
  resourceGroup: string;
  /** Name of the network (2-64 characters). Generated when omitted. Changing it replaces the network. */
  name?: string;
  /**
   * Location of the network. Changing it replaces the network.
   * @default the resource group's location
   */
  location?: string;
  /**
   * CIDR blocks of the network. Can be changed in place as long as every
   * subnet stays inside them.
   * @default ["10.0.0.0/16"]
   */
  addressPrefixes?: string[];
  /** Custom DNS servers. Omit to use Azure-provided DNS. */
  dnsServers?: string[];
  /** User tags. */
  tags?: Record<string, string>;
}

export interface VirtualNetworkAttributes {
  /** Name of the network. */
  name: string;
  /** Name of the network (alias of `name`). */
  virtualNetworkName: string;
  /** ARM ID of the network. */
  virtualNetworkId: string;
  /** Resource group of the network. */
  resourceGroup: string;
  /** Location of the network. */
  location: string;
  /** CIDR blocks of the network. */
  addressPrefixes: string[];
  /** User tags. */
  tags: Record<string, string>;
}

export interface VirtualNetwork extends Resource<
  "Azure.Network.VirtualNetwork",
  VirtualNetworkProps,
  VirtualNetworkAttributes,
  never,
  Providers
> {}

/**
 * An Azure virtual network (`Microsoft.Network/virtualNetworks`).
 *
 * Subnets are separate `Azure.Network.Subnet` resources. Updating the
 * network never touches its subnets or peerings: the provider writes back
 * the subnets Azure reports, so the two resources never fight.
 *
 * ### Creating a Network
 * **Example:** Network with an app subnet
 * ```typescript
 * const vnet = yield* Azure.Network.VirtualNetwork("vnet", {
 *   resourceGroup: group.resourceGroupName,
 *   addressPrefixes: ["10.10.0.0/16"],
 * });
 * const apps = yield* Azure.Network.Subnet("apps", {
 *   resourceGroup: group.resourceGroupName,
 *   virtualNetwork: vnet.virtualNetworkName,
 *   addressPrefix: "10.10.0.0/23",
 *   delegations: ["Microsoft.App/environments"],
 * });
 * ```
 *
 * @resource
 */
export const VirtualNetwork = Resource<VirtualNetwork>("Azure.Network.VirtualNetwork");

const vnetName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 64 });

const getVnet = (resourceGroup: string, name: string) =>
  Effect.flatMap(networkClient, (client) =>
    orUndefinedIfNotFound(azure("virtualNetworks.get", () => client.virtualNetworks.get(resourceGroup, name))),
  );

const same = (a: string[] | undefined, b: string[] | undefined) =>
  JSON.stringify([...(a ?? [])].sort()) === JSON.stringify([...(b ?? [])].sort());

const toAttrs = (resourceGroup: string, name: string, vnet: SdkVirtualNetwork): VirtualNetworkAttributes => ({
  name,
  virtualNetworkName: name,
  virtualNetworkId: vnet.id!,
  resourceGroup,
  location: vnet.location ?? "",
  addressPrefixes: vnet.addressSpace?.addressPrefixes ?? [],
  tags: userTags(vnet.tags),
});

export const VirtualNetworkProvider = () =>
  Provider.succeed(VirtualNetwork, {
    stables: ["name", "virtualNetworkName", "virtualNetworkId", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds);
    }),

    list: () =>
      listOwned(
        "Microsoft.Network/virtualNetworks",
        (r) =>
          getVnet(r.resourceGroup, r.name).pipe(
            Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o)),
          )
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* vnetName(id, olds.name));
      const observed = yield* getVnet(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Network");
      const client = yield* networkClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* vnetName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const addressPrefixes = news.addressPrefixes ?? ["10.0.0.0/16"];
      const dnsServers = news.dnsServers ?? [];

      let observed = yield* getVnet(resourceGroup, name);
      if (observed === undefined) {
        const location = yield* resolveLocation(resourceGroup, news.location, output?.location);
        observed = yield* azure("virtualNetworks.createOrUpdate", () =>
          client.virtualNetworks.createOrUpdate(resourceGroup, name, {
            location,
            tags,
            addressSpace: { addressPrefixes },
            dhcpOptions: { dnsServers },
          }),
        );
      } else if (
        !same(observed.addressSpace?.addressPrefixes, addressPrefixes) ||
        !same(observed.dhcpOptions?.dnsServers, dnsServers)
      ) {
        // A PUT replaces the subnet list: send back the observed subnets and
        // peerings so the Subnet resources (and anything outside Alchemy) stay.
        const current = observed;
        observed = yield* azure("virtualNetworks.createOrUpdate", () =>
          client.virtualNetworks.createOrUpdate(resourceGroup, name, {
            ...current,
            tags,
            addressSpace: { addressPrefixes },
            dhcpOptions: { dnsServers },
          }),
        );
      } else if (tagsDiffer(observed.tags, tags)) {
        observed = yield* azure("virtualNetworks.updateTags", () =>
          client.virtualNetworks.updateTags(resourceGroup, name, { tags }),
        );
      }
      return toAttrs(resourceGroup, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* networkClient;
      yield* ignoreNotFound(
        azure("virtualNetworks.delete", () => client.virtualNetworks.delete(output.resourceGroup, output.name)),
      );
    }),
  });
