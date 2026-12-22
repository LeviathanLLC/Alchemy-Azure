import type { VirtualNetworkPeering as SdkPeering } from "@azure/arm-network";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, hasCode, ignoreNotFound, orUndefinedIfNotFound, physicalName, retryWhile, sameName } from "../Arm.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { networkClient } from "./Client.ts";

export interface VirtualNetworkPeeringProps {
  /** Resource group of the local virtual network. Changing it replaces the peering. */
  resourceGroup: string;
  /** Name of the local virtual network. Changing it replaces the peering. */
  virtualNetwork: string;
  /** Name of the peering. Generated when omitted. Changing it replaces the peering. */
  name?: string;
  /** ARM ID of the remote virtual network (any resource group, subscription or region). Changing it replaces the peering. */
  remoteVirtualNetworkId: string;
  /** Let resources in the two networks reach each other. @default true */
  allowVirtualNetworkAccess?: boolean;
  /** Accept traffic the remote network forwards (from an appliance or firewall in a hub). @default false */
  allowForwardedTraffic?: boolean;
  /** Let the remote network use this network's VPN/ExpressRoute gateway (set on the hub side). @default false */
  allowGatewayTransit?: boolean;
  /** Use the remote network's gateway (set on the spoke side). @default false */
  useRemoteGateways?: boolean;
}

export interface VirtualNetworkPeeringAttributes {
  /** Name of the peering. */
  name: string;
  /** ARM ID of the peering. */
  peeringId: string;
  /** Resource group of the local network. */
  resourceGroup: string;
  /** Name of the local network. */
  virtualNetwork: string;
  /** `Initiated` until the other direction exists, then `Connected`. */
  peeringState: string;
}

export interface VirtualNetworkPeering extends Resource<
  "Azure.Network.VirtualNetworkPeering",
  VirtualNetworkPeeringProps,
  VirtualNetworkPeeringAttributes,
  never,
  Providers
> {}

/**
 * One direction of a virtual network peering
 * (`Microsoft.Network/virtualNetworks/virtualNetworkPeerings`). Traffic
 * flows once both directions exist: declare one on each network.
 *
 * ### Hub and Spoke
 * **Example:** Peer a spoke with a hub, both ways
 * ```typescript
 * yield* Azure.Network.VirtualNetworkPeering("hub-to-spoke", {
 *   resourceGroup,
 *   virtualNetwork: hub.virtualNetworkName,
 *   remoteVirtualNetworkId: spoke.virtualNetworkId,
 * });
 * yield* Azure.Network.VirtualNetworkPeering("spoke-to-hub", {
 *   resourceGroup,
 *   virtualNetwork: spoke.virtualNetworkName,
 *   remoteVirtualNetworkId: hub.virtualNetworkId,
 *   allowForwardedTraffic: true,
 * });
 * ```
 *
 * @resource
 */
export const VirtualNetworkPeering = Resource<VirtualNetworkPeering>("Azure.Network.VirtualNetworkPeering");

const peeringName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 80 });

const getPeering = (resourceGroup: string, vnet: string, name: string) =>
  Effect.flatMap(networkClient, (client) =>
    orUndefinedIfNotFound(
      azure("virtualNetworkPeerings.get", () => client.virtualNetworkPeerings.get(resourceGroup, vnet, name)),
    ),
  );

/** Writes to one network (and its peer) are serialized by Azure. */
const retryBusy = retryWhile(hasCode("AnotherOperationInProgress", "RetryableError", "ReferencedResourceNotProvisioned"), {
  times: 18,
  spacing: "10 seconds",
});

const toAttrs = (resourceGroup: string, vnet: string, name: string, p: SdkPeering): VirtualNetworkPeeringAttributes => ({
  name,
  peeringId: p.id!,
  resourceGroup,
  virtualNetwork: vnet,
  peeringState: p.peeringState ?? "",
});

export const VirtualNetworkPeeringProvider = () =>
  Provider.succeed(VirtualNetworkPeering, {
    stables: ["name", "peeringId", "resourceGroup", "virtualNetwork"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      for (const [key, current] of [
        ["name", output.name],
        ["resourceGroup", output.resourceGroup],
        ["virtualNetwork", output.virtualNetwork],
        ["remoteVirtualNetworkId", olds?.remoteVirtualNetworkId],
      ] as const) {
        if (n[key] === undefined || current === undefined) continue;
        // One peering per pair of networks: delete the old one first.
        if (typeof n[key] !== "string" || !sameName(n[key] as string, current))
          return { action: "replace", deleteFirst: true } as const;
      }
      return undefined;
    }),

    // Untagged child resource: deleted with its network, nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const vnet = output?.virtualNetwork ?? olds.virtualNetwork;
      const name = output?.name ?? (yield* peeringName(id, olds.name));
      const observed = yield* getPeering(resourceGroup, vnet, name);
      return observed === undefined ? undefined : toAttrs(resourceGroup, vnet, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* networkClient;
      const { resourceGroup, virtualNetwork } = news;
      const name = news.name ?? output?.name ?? (yield* peeringName(id, undefined));
      const desired = {
        allowVirtualNetworkAccess: news.allowVirtualNetworkAccess ?? true,
        allowForwardedTraffic: news.allowForwardedTraffic ?? false,
        allowGatewayTransit: news.allowGatewayTransit ?? false,
        useRemoteGateways: news.useRemoteGateways ?? false,
      };

      let observed = yield* getPeering(resourceGroup, virtualNetwork, name);
      const inSync =
        observed !== undefined &&
        (observed.allowVirtualNetworkAccess ?? true) === desired.allowVirtualNetworkAccess &&
        (observed.allowForwardedTraffic ?? false) === desired.allowForwardedTraffic &&
        (observed.allowGatewayTransit ?? false) === desired.allowGatewayTransit &&
        (observed.useRemoteGateways ?? false) === desired.useRemoteGateways &&
        // The remote network's address space changed: resync the peering.
        (observed.peeringSyncLevel ?? "FullyInSync") === "FullyInSync";
      if (!inSync) {
        observed = yield* azure("virtualNetworkPeerings.createOrUpdate", () =>
          client.virtualNetworkPeerings.createOrUpdate(
            resourceGroup,
            virtualNetwork,
            name,
            { ...desired, remoteVirtualNetwork: { id: news.remoteVirtualNetworkId } },
            observed !== undefined && observed.peeringSyncLevel !== undefined && observed.peeringSyncLevel !== "FullyInSync"
              ? { syncRemoteAddressSpace: "true" }
              : undefined,
          ),
        ).pipe(retryBusy);
      }
      return toAttrs(resourceGroup, virtualNetwork, name, observed!);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* networkClient;
      yield* ignoreNotFound(
        azure("virtualNetworkPeerings.delete", () =>
          client.virtualNetworkPeerings.delete(output.resourceGroup, output.virtualNetwork, output.name),
        ),
      ).pipe(retryBusy);
    }),
  });
