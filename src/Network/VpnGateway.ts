import type {
  LocalNetworkGateway as SdkLocalNetworkGateway,
  VirtualNetworkGateway as SdkVirtualNetworkGateway,
  VirtualNetworkGatewayConnection as SdkConnection,
} from "@azure/arm-network";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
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
import { listOwned } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { networkClient } from "./Client.ts";
import { connectionsClient } from "./internal/ConnectionsClient.ts";
import { lower, retryBusy, retryInUse, sorted } from "./internal/Gateways.ts";

// ---------------------------------------------------------------------------
// VirtualNetworkGateway
// ---------------------------------------------------------------------------

export interface VirtualNetworkGatewayProps {
  /** Resource group to create the gateway in. Changing it replaces the gateway. */
  resourceGroup: string;
  /** Name of the gateway. Generated when omitted. Changing it replaces the gateway. */
  name?: string;
  /**
   * Location of the gateway. Changing it replaces the gateway.
   * @default the resource group's location
   */
  location?: string;
  /**
   * SKU. Zone-redundant `...AZ` SKUs need zone-redundant public IPs
   * (`zones: ["1","2","3"]`); Azure no longer creates the non-AZ VpnGw1-5.
   * @default "VpnGw1AZ"
   */
  sku?: "Basic" | "VpnGw1AZ" | "VpnGw2AZ" | "VpnGw3AZ" | "VpnGw4AZ" | "VpnGw5AZ" | "VpnGw1" | "VpnGw2" | "VpnGw3";
  /** Gateway generation. Changing it replaces the gateway. @default Azure's choice for the SKU */
  generation?: "Generation1" | "Generation2";
  /** ARM ID of the network's `GatewaySubnet` (/27 or larger). Changing it replaces the gateway. */
  subnetId: string;
  /** ARM ID of a Standard public IP. */
  publicIpAddressId: string;
  /** Active-active mode: needs `secondPublicIpAddressId`. @default false */
  activeActive?: boolean;
  /** Second public IP for active-active mode. */
  secondPublicIpAddressId?: string;
  /** BGP with the on-premises device. @default false */
  enableBgp?: boolean;
  /** BGP ASN of the gateway. @default 65515 */
  asn?: number;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface VirtualNetworkGatewayAttributes {
  /** Name of the gateway. */
  name: string;
  /** ARM ID of the gateway: pass it to `Azure.Network.VirtualNetworkGatewayConnection`. */
  virtualNetworkGatewayId: string;
  /** BGP peering address(es) of the gateway, comma-separated. */
  bgpPeeringAddress: string;
  /** BGP ASN of the gateway. */
  asn: number;
  /** Resource group of the gateway. */
  resourceGroup: string;
  /** Location of the gateway. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface VirtualNetworkGateway extends Resource<
  "Azure.Network.VirtualNetworkGateway",
  VirtualNetworkGatewayProps,
  VirtualNetworkGatewayAttributes,
  never,
  Providers
> {}

/**
 * A route-based VPN gateway (`Microsoft.Network/virtualNetworkGateways`) in
 * a virtual network's `GatewaySubnet`, for site-to-site and VNet-to-VNet
 * IPsec connections. Bills by the hour; creating or deleting one takes
 * 30-45 minutes.
 *
 * ### Site-to-Site VPN
 * **Example:** Gateway, on-premises site and an IPsec connection
 * ```typescript
 * const ip = yield* Azure.Network.PublicIPAddress("vpn", { resourceGroup, zones: ["1", "2", "3"] });
 * const gateway = yield* Azure.Network.VirtualNetworkGateway("vpn", {
 *   resourceGroup,
 *   subnetId: gatewaySubnet.subnetId,
 *   publicIpAddressId: ip.publicIpAddressId,
 * });
 * const office = yield* Azure.Network.LocalNetworkGateway("office", {
 *   resourceGroup,
 *   gatewayIpAddress: "203.0.113.10",
 *   addressPrefixes: ["192.168.0.0/16"],
 * });
 * yield* Azure.Network.VirtualNetworkGatewayConnection("office", {
 *   resourceGroup,
 *   virtualNetworkGatewayId: gateway.virtualNetworkGatewayId,
 *   localNetworkGatewayId: office.localNetworkGatewayId,
 *   sharedKey: Redacted.make(process.env.VPN_PSK!),
 * });
 * ```
 *
 * @resource
 */
export const VirtualNetworkGateway = Resource<VirtualNetworkGateway>("Azure.Network.VirtualNetworkGateway");

const gatewayName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 80 });

const getGateway = (resourceGroup: string, name: string) =>
  Effect.flatMap(networkClient, (client) =>
    orUndefinedIfNotFound(
      azure("virtualNetworkGateways.get", () => client.virtualNetworkGateways.get(resourceGroup, name)),
    ),
  );

const gatewayView = (g: SdkVirtualNetworkGateway, news: VirtualNetworkGatewayProps) =>
  JSON.stringify({
    sku: g.sku?.name ?? "",
    generation: news.generation === undefined ? null : (g.vpnGatewayGeneration ?? ""),
    type: g.gatewayType ?? "Vpn",
    vpnType: g.vpnType ?? "RouteBased",
    subnet: lower((g.ipConfigurations ?? [])[0]?.subnet?.id),
    ips: sorted((g.ipConfigurations ?? []).map((c) => c.publicIPAddress?.id ?? "")),
    active: g.active ?? false,
    bgp: g.enableBgp ?? false,
    asn: g.enableBgp || news.asn !== undefined ? (g.bgpSettings?.asn ?? 65515) : null,
  });

const desiredGatewayBody = (news: VirtualNetworkGatewayProps): SdkVirtualNetworkGateway => {
  const sku = news.sku ?? "VpnGw1AZ";
  const ips = [news.publicIpAddressId, ...(news.activeActive && news.secondPublicIpAddressId ? [news.secondPublicIpAddressId] : [])];
  return {
    gatewayType: "Vpn",
    vpnType: "RouteBased",
    sku: { name: sku, tier: sku },
    ...(news.generation ? { vpnGatewayGeneration: news.generation } : {}),
    ipConfigurations: ips.map((ip, i) => ({
      name: i === 0 ? "default" : "activeActive",
      privateIPAllocationMethod: "Dynamic",
      subnet: { id: news.subnetId },
      publicIPAddress: { id: ip },
    })),
    active: news.activeActive ?? false,
    enableBgp: news.enableBgp ?? false,
    ...(news.asn !== undefined || news.enableBgp ? { bgpSettings: { asn: news.asn ?? 65515 } } : {}),
  };
};

const gatewayAttrs = (resourceGroup: string, name: string, g: SdkVirtualNetworkGateway): VirtualNetworkGatewayAttributes => ({
  name,
  virtualNetworkGatewayId: g.id!,
  bgpPeeringAddress: g.bgpSettings?.bgpPeeringAddress ?? "",
  asn: g.bgpSettings?.asn ?? 65515,
  resourceGroup,
  location: g.location ?? "",
  tags: userTags(g.tags),
});

export const VirtualNetworkGatewayProvider = () =>
  Provider.succeed(VirtualNetworkGateway, {
    stables: ["name", "virtualNetworkGatewayId", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, ["subnetId", "generation"]);
    }),

    list: () =>
      listOwned("Microsoft.Network/virtualNetworkGateways", (r) =>
        getGateway(r.resourceGroup, r.name).pipe(Effect.map((o) => o && gatewayAttrs(r.resourceGroup, r.name, o))),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* gatewayName(id, olds.name));
      const observed = yield* getGateway(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = gatewayAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Network");
      const client = yield* networkClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* gatewayName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const desired = desiredGatewayBody(news);

      let observed = yield* getGateway(resourceGroup, name);
      if (observed === undefined || gatewayView(observed, news) !== gatewayView(desired, news)) {
        const location = yield* resolveLocation(resourceGroup, news.location, observed?.location ?? output?.location);
        observed = yield* azure("virtualNetworkGateways.createOrUpdate", () =>
          client.virtualNetworkGateways.createOrUpdate(resourceGroup, name, { location, tags, ...desired }),
        ).pipe(retryBusy);
      } else if (tagsDiffer(observed.tags, tags)) {
        observed = yield* azure("virtualNetworkGateways.updateTags", () =>
          client.virtualNetworkGateways.updateTags(resourceGroup, name, { tags }),
        ).pipe(retryBusy);
      }
      return gatewayAttrs(resourceGroup, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* networkClient;
      yield* ignoreNotFound(
        azure("virtualNetworkGateways.delete", () =>
          client.virtualNetworkGateways.delete(output.resourceGroup, output.name),
        ),
      ).pipe(retryInUse("InUseVirtualNetworkGatewayCannotBeDeleted"));
    }),
  });

// ---------------------------------------------------------------------------
// LocalNetworkGateway
// ---------------------------------------------------------------------------

export interface LocalNetworkGatewayProps {
  /** Resource group to create the local gateway in. Changing it replaces it. */
  resourceGroup: string;
  /** Name of the local gateway. Generated when omitted. Changing it replaces it. */
  name?: string;
  /**
   * Location. Changing it replaces the local gateway.
   * @default the resource group's location
   */
  location?: string;
  /** Public IP of the on-premises VPN device. Either this or `fqdn`. */
  gatewayIpAddress?: string;
  /** FQDN of the on-premises VPN device. */
  fqdn?: string;
  /** On-premises address ranges reached through the connection. */
  addressPrefixes?: string[];
  /** BGP settings of the on-premises device. */
  bgp?: { asn: number; peeringAddress: string };
  /** User tags. */
  tags?: Record<string, string>;
}

export interface LocalNetworkGatewayAttributes {
  /** Name of the local gateway. */
  name: string;
  /** ARM ID of the local gateway. */
  localNetworkGatewayId: string;
  /** Resource group of the local gateway. */
  resourceGroup: string;
  /** Location of the local gateway. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface LocalNetworkGateway extends Resource<
  "Azure.Network.LocalNetworkGateway",
  LocalNetworkGatewayProps,
  LocalNetworkGatewayAttributes,
  never,
  Providers
> {}

/**
 * A local network gateway (`Microsoft.Network/localNetworkGateways`): the
 * on-premises side of a site-to-site VPN, its device address and the
 * address ranges behind it. Costs nothing by itself.
 *
 * ### Describing an Office
 * **Example:** Office network behind a VPN device
 * ```typescript
 * const office = yield* Azure.Network.LocalNetworkGateway("office", {
 *   resourceGroup,
 *   gatewayIpAddress: "203.0.113.10",
 *   addressPrefixes: ["192.168.0.0/16"],
 * });
 * ```
 *
 * @resource
 */
export const LocalNetworkGateway = Resource<LocalNetworkGateway>("Azure.Network.LocalNetworkGateway");

const localName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 80 });

const getLocal = (resourceGroup: string, name: string) =>
  Effect.flatMap(networkClient, (client) =>
    orUndefinedIfNotFound(azure("localNetworkGateways.get", () => client.localNetworkGateways.get(resourceGroup, name))),
  );

const localView = (g: SdkLocalNetworkGateway) =>
  JSON.stringify({
    ip: g.gatewayIpAddress ?? "",
    fqdn: lower(g.fqdn),
    prefixes: sorted(g.localNetworkAddressSpace?.addressPrefixes),
    bgp: g.bgpSettings?.asn ? { asn: g.bgpSettings.asn, address: g.bgpSettings.bgpPeeringAddress ?? "" } : null,
  });

const desiredLocal = (news: LocalNetworkGatewayProps): SdkLocalNetworkGateway => ({
  ...(news.gatewayIpAddress ? { gatewayIpAddress: news.gatewayIpAddress } : {}),
  ...(news.fqdn ? { fqdn: news.fqdn } : {}),
  localNetworkAddressSpace: { addressPrefixes: news.addressPrefixes ?? [] },
  ...(news.bgp ? { bgpSettings: { asn: news.bgp.asn, bgpPeeringAddress: news.bgp.peeringAddress } } : {}),
});

const localAttrs = (resourceGroup: string, name: string, g: SdkLocalNetworkGateway): LocalNetworkGatewayAttributes => ({
  name,
  localNetworkGatewayId: g.id!,
  resourceGroup,
  location: g.location ?? "",
  tags: userTags(g.tags),
});

export const LocalNetworkGatewayProvider = () =>
  Provider.succeed(LocalNetworkGateway, {
    stables: ["name", "localNetworkGatewayId", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds);
    }),

    list: () =>
      listOwned("Microsoft.Network/localNetworkGateways", (r) =>
        getLocal(r.resourceGroup, r.name).pipe(Effect.map((o) => o && localAttrs(r.resourceGroup, r.name, o))),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* localName(id, olds.name));
      const observed = yield* getLocal(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = localAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Network");
      const client = yield* networkClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* localName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const desired = desiredLocal(news);

      let observed = yield* getLocal(resourceGroup, name);
      if (observed === undefined || localView(observed) !== localView(desired)) {
        const location = yield* resolveLocation(resourceGroup, news.location, observed?.location ?? output?.location);
        observed = yield* azure("localNetworkGateways.createOrUpdate", () =>
          client.localNetworkGateways.createOrUpdate(resourceGroup, name, { location, tags, ...desired }),
        ).pipe(retryBusy);
      } else if (tagsDiffer(observed.tags, tags)) {
        observed = yield* azure("localNetworkGateways.updateTags", () =>
          client.localNetworkGateways.updateTags(resourceGroup, name, { tags }),
        ).pipe(retryBusy);
      }
      return localAttrs(resourceGroup, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* networkClient;
      yield* ignoreNotFound(
        azure("localNetworkGateways.delete", () => client.localNetworkGateways.delete(output.resourceGroup, output.name)),
      ).pipe(retryInUse("InUseLocalNetworkGatewayCannotBeDeleted"));
    }),
  });

// ---------------------------------------------------------------------------
// VirtualNetworkGatewayConnection
// ---------------------------------------------------------------------------

export interface VirtualNetworkGatewayConnectionProps {
  /** Resource group to create the connection in. Changing it replaces the connection. */
  resourceGroup: string;
  /** Name of the connection. Generated when omitted. Changing it replaces the connection. */
  name?: string;
  /**
   * Location: the gateway's. Changing it replaces the connection.
   * @default the resource group's location
   */
  location?: string;
  /** ARM ID of the Azure-side gateway. Changing it replaces the connection. */
  virtualNetworkGatewayId: string;
  /** ARM ID of a local network gateway: a site-to-site (IPsec) connection. Changing it replaces the connection. */
  localNetworkGatewayId?: string;
  /** ARM ID of another virtual network gateway: a VNet-to-VNet connection. Changing it replaces the connection. */
  peerVirtualNetworkGatewayId?: string;
  /** IPsec pre-shared key. Both sides must use the same one. */
  sharedKey: Redacted.Redacted<string> | string;
  /** @default "IKEv2" */
  connectionProtocol?: "IKEv2" | "IKEv1";
  /** BGP over the connection (both gateways need BGP). @default false */
  enableBgp?: boolean;
  /** Policy-based traffic selectors, for policy-based devices. @default false */
  usePolicyBasedTrafficSelectors?: boolean;
  /** Dead peer detection timeout in seconds (9-3600). @default 45 */
  dpdTimeoutSeconds?: number;
  /** @default 0 */
  routingWeight?: number;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface VirtualNetworkGatewayConnectionAttributes {
  /** Name of the connection. */
  name: string;
  /** ARM ID of the connection. */
  connectionId: string;
  /** Connection status when last deployed (`Connected`, `NotConnected`, `Connecting`, `Unknown`). */
  connectionStatus: string;
  /** Resource group of the connection. */
  resourceGroup: string;
  /** Location of the connection. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface VirtualNetworkGatewayConnection extends Resource<
  "Azure.Network.VirtualNetworkGatewayConnection",
  VirtualNetworkGatewayConnectionProps,
  VirtualNetworkGatewayConnectionAttributes,
  never,
  Providers
> {}

/**
 * A VPN connection (`Microsoft.Network/connections`) from a virtual network
 * gateway to an on-premises site (IPsec) or another gateway (VNet-to-VNet),
 * authenticated with a pre-shared key. The key is write-only in ARM: the
 * provider compares it through the connection's shared-key endpoint.
 *
 * ### Connecting an Office
 * **Example:** See `Azure.Network.VirtualNetworkGateway`.
 *
 * @resource
 */
export const VirtualNetworkGatewayConnection = Resource<VirtualNetworkGatewayConnection>(
  "Azure.Network.VirtualNetworkGatewayConnection",
);

const connectionName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 80 });

const reveal = (value: Redacted.Redacted<string> | string) => (typeof value === "string" ? value : Redacted.value(value));

const getConnection = (resourceGroup: string, name: string) =>
  Effect.flatMap(connectionsClient, (client) =>
    orUndefinedIfNotFound(
      azure("virtualNetworkGatewayConnections.get", () =>
        client.virtualNetworkGatewayConnections.get(resourceGroup, name),
      ),
    ),
  );

const connectionView = (c: SdkConnection) =>
  JSON.stringify({
    type: c.connectionType,
    gateway: lower(c.virtualNetworkGateway1?.id),
    local: lower(c.localNetworkGateway2?.id),
    peer: lower(c.virtualNetworkGateway2?.id),
    protocol: c.connectionProtocol ?? "IKEv2",
    bgp: c.enableBgp ?? false,
    policyBased: c.usePolicyBasedTrafficSelectors ?? false,
    dpd: c.dpdTimeoutSeconds ?? 45,
    weight: c.routingWeight ?? 0,
  });

const desiredConnection = (news: VirtualNetworkGatewayConnectionProps): Omit<SdkConnection, "location"> =>
  ({
    connectionType: news.peerVirtualNetworkGatewayId ? "Vnet2Vnet" : "IPsec",
    virtualNetworkGateway1: { id: news.virtualNetworkGatewayId },
    ...(news.localNetworkGatewayId ? { localNetworkGateway2: { id: news.localNetworkGatewayId } } : {}),
    ...(news.peerVirtualNetworkGatewayId ? { virtualNetworkGateway2: { id: news.peerVirtualNetworkGatewayId } } : {}),
    connectionProtocol: news.connectionProtocol ?? "IKEv2",
    enableBgp: news.enableBgp ?? false,
    usePolicyBasedTrafficSelectors: news.usePolicyBasedTrafficSelectors ?? false,
    dpdTimeoutSeconds: news.dpdTimeoutSeconds ?? 45,
    routingWeight: news.routingWeight ?? 0,
  }) as Omit<SdkConnection, "location">;

const connectionAttrs = (
  resourceGroup: string,
  name: string,
  c: SdkConnection,
): VirtualNetworkGatewayConnectionAttributes => ({
  name,
  connectionId: c.id!,
  connectionStatus: c.connectionStatus ?? "Unknown",
  resourceGroup,
  location: c.location ?? "",
  tags: userTags(c.tags),
});

export const VirtualNetworkGatewayConnectionProvider = () =>
  Provider.succeed(VirtualNetworkGatewayConnection, {
    stables: ["name", "connectionId", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, ["virtualNetworkGatewayId", "localNetworkGatewayId", "peerVirtualNetworkGatewayId"]);
    }),

    list: () =>
      listOwned("Microsoft.Network/connections", (r) =>
        getConnection(r.resourceGroup, r.name).pipe(
          Effect.map((o) => o && connectionAttrs(r.resourceGroup, r.name, o)),
        ),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* connectionName(id, olds.name));
      const observed = yield* getConnection(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = connectionAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Network");
      const client = yield* connectionsClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* connectionName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const desired = desiredConnection(news);
      const sharedKey = reveal(news.sharedKey);

      let observed = yield* getConnection(resourceGroup, name);
      if (observed === undefined || connectionView(observed) !== connectionView(desired as SdkConnection)) {
        const location = yield* resolveLocation(resourceGroup, news.location, observed?.location ?? output?.location);
        observed = yield* azure("virtualNetworkGatewayConnections.createOrUpdate", () =>
          client.virtualNetworkGatewayConnections.createOrUpdate(resourceGroup, name, {
            location,
            tags,
            ...desired,
            sharedKey,
          } as SdkConnection),
        ).pipe(retryBusy);
        return connectionAttrs(resourceGroup, name, observed);
      }

      // The key is write-only on the connection: compare it through the shared-key endpoint.
      const current = yield* azure("virtualNetworkGatewayConnections.getSharedKey", () =>
        client.virtualNetworkGatewayConnections.getSharedKey(resourceGroup, name),
      );
      if (current.value !== sharedKey) {
        yield* azure("virtualNetworkGatewayConnections.setSharedKey", () =>
          client.virtualNetworkGatewayConnections.setSharedKey(resourceGroup, name, { value: sharedKey }),
        ).pipe(retryBusy);
      }
      if (tagsDiffer(observed.tags, tags)) {
        observed = yield* azure("virtualNetworkGatewayConnections.updateTags", () =>
          client.virtualNetworkGatewayConnections.updateTags(resourceGroup, name, { tags }),
        ).pipe(retryBusy);
      }
      return connectionAttrs(resourceGroup, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* connectionsClient;
      yield* ignoreNotFound(
        azure("virtualNetworkGatewayConnections.delete", () =>
          client.virtualNetworkGatewayConnections.delete(output.resourceGroup, output.name),
        ),
      ).pipe(retryBusy);
    }),
  });
