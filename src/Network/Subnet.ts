import type { Subnet as SdkSubnet } from "@azure/arm-network";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, hasCode, ignoreNotFound, orUndefinedIfNotFound, physicalName, retryWhile, sameName } from "../Arm.ts";
import type { Providers } from "../Providers.ts";
import { networkClient } from "./Client.ts";
import { listNone } from "../internal/List.ts";

export interface SubnetProps {
  /** Resource group of the virtual network. Changing it replaces the subnet. */
  resourceGroup: string;
  /** Name of the virtual network. Changing it replaces the subnet. */
  virtualNetwork: string;
  /** Name of the subnet (1-80 characters). Generated when omitted. Changing it replaces the subnet. */
  name?: string;
  /** CIDR block of the subnet, inside the network's address space. */
  addressPrefix: string;
  /** ARM ID of a network security group to associate. */
  networkSecurityGroupId?: string;
  /** ARM ID of a NAT gateway for outbound traffic. */
  natGatewayId?: string;
  /**
   * ARM ID of a route table (`Azure.Network.RouteTable`) for user-defined
   * routes. When omitted, a route table attached outside Alchemy (AKS
   * kubenet attaches its own) is left alone.
   */
  routeTableId?: string;
  /**
   * Services the subnet is delegated to, e.g. `Microsoft.App/environments`
   * (Container Apps), `Microsoft.Web/serverFarms` (App Service VNet
   * integration), `Microsoft.DBforPostgreSQL/flexibleServers`.
   */
  delegations?: string[];
  /** Service endpoints, e.g. `Microsoft.Storage`, `Microsoft.KeyVault`. */
  serviceEndpoints?: string[];
  /**
   * Apply network policies (NSGs, route tables) to private endpoints in the subnet.
   * @default "Disabled"
   */
  privateEndpointNetworkPolicies?: "Enabled" | "Disabled";
  /**
   * Network policies for Private Link service NAT IPs in the subnet: must be
   * `"Disabled"` in the subnet of an `Azure.Network.PrivateLinkService`.
   * @default "Enabled"
   */
  privateLinkServiceNetworkPolicies?: "Enabled" | "Disabled";
  /**
   * Give VMs in the subnet default outbound internet access. Set `false` for
   * a private subnet (outbound only through a NAT gateway or firewall).
   * @default Azure's default for the network
   */
  defaultOutboundAccess?: boolean;
}

export interface SubnetAttributes {
  /** Name of the subnet. */
  name: string;
  /** Name of the subnet (alias of `name`). */
  subnetName: string;
  /** ARM ID of the subnet: pass it to environments, clusters and private endpoints. */
  subnetId: string;
  /** Resource group of the virtual network. */
  resourceGroup: string;
  /** Name of the virtual network. */
  virtualNetwork: string;
  /** CIDR block of the subnet. */
  addressPrefix: string;
}

export interface Subnet extends Resource<
  "Azure.Network.Subnet",
  SubnetProps,
  SubnetAttributes,
  never,
  Providers
> {}

/**
 * A subnet of a virtual network (`Microsoft.Network/virtualNetworks/subnets`).
 *
 * Subnets carry no tags, so an existing subnet with the same name is adopted
 * silently. Azure serializes writes to one network, so concurrent subnet
 * changes are retried. Deleting a subnet that a resource still uses is
 * retried for up to 3 minutes, since services such as Container Apps release
 * their subnet some time after they are deleted.
 *
 * ### Creating a Subnet
 * **Example:** Private subnet behind a NAT gateway and an NSG
 * ```typescript
 * const subnet = yield* Azure.Network.Subnet("workers", {
 *   resourceGroup: group.resourceGroupName,
 *   virtualNetwork: vnet.virtualNetworkName,
 *   addressPrefix: "10.10.4.0/24",
 *   networkSecurityGroupId: nsg.networkSecurityGroupId,
 *   natGatewayId: nat.natGatewayId,
 *   defaultOutboundAccess: false,
 * });
 * ```
 *
 * @resource
 */
export const Subnet = Resource<Subnet>("Azure.Network.Subnet");

const subnetName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 80 });

const getSubnet = (resourceGroup: string, vnet: string, name: string) =>
  Effect.flatMap(networkClient, (client) =>
    orUndefinedIfNotFound(azure("subnets.get", () => client.subnets.get(resourceGroup, vnet, name))),
  );

/** Writes to one network are serialized by Azure: retry the losers. */
/** Subnet writes to one network are serialized and throttled (429 `RetryableError`) when several land at once. */
const retryBusy = retryWhile(hasCode("AnotherOperationInProgress", "RetryableError", "ReferencedResourceNotProvisioned"), {
  times: 30,
  spacing: "10 seconds",
});

const lower = (s: string | undefined) => s?.toLowerCase() ?? null;

/** The parts of a subnet this resource manages, normalized for comparison. */
export const subnetView = (s: SdkSubnet, news: { defaultOutboundAccess?: boolean; routeTableId?: string }) =>
  JSON.stringify({
    addressPrefix: s.addressPrefix ?? s.addressPrefixes?.[0] ?? null,
    nsg: lower(s.networkSecurityGroup?.id),
    nat: lower(s.natGateway?.id),
    routeTable: news.routeTableId === undefined ? null : lower(s.routeTable?.id),
    delegations: (s.delegations ?? []).map((d) => d.serviceName?.toLowerCase()).sort(),
    serviceEndpoints: (s.serviceEndpoints ?? []).map((e) => e.service?.toLowerCase()).sort(),
    privateEndpointNetworkPolicies: s.privateEndpointNetworkPolicies ?? "Disabled",
    privateLinkServiceNetworkPolicies: s.privateLinkServiceNetworkPolicies ?? "Enabled",
    // Azure reports a value even when none was set: compare only when requested.
    defaultOutboundAccess: news.defaultOutboundAccess === undefined ? null : (s.defaultOutboundAccess ?? null),
  });

const desiredSubnet = (news: SubnetProps): SdkSubnet => ({
  addressPrefix: news.addressPrefix,
  networkSecurityGroup: news.networkSecurityGroupId ? { id: news.networkSecurityGroupId } : undefined,
  natGateway: news.natGatewayId ? { id: news.natGatewayId } : undefined,
  ...(news.routeTableId !== undefined ? { routeTable: { id: news.routeTableId } } : {}),
  delegations: (news.delegations ?? []).map((serviceName) => ({
    name: serviceName.replace(/[^a-zA-Z0-9]/g, "-"),
    serviceName,
  })),
  serviceEndpoints: (news.serviceEndpoints ?? []).map((service) => ({ service })),
  privateEndpointNetworkPolicies: news.privateEndpointNetworkPolicies ?? "Disabled",
  privateLinkServiceNetworkPolicies: news.privateLinkServiceNetworkPolicies ?? "Enabled",
  ...(news.defaultOutboundAccess !== undefined ? { defaultOutboundAccess: news.defaultOutboundAccess } : {}),
});

const toAttrs = (resourceGroup: string, vnet: string, name: string, subnet: SdkSubnet): SubnetAttributes => ({
  name,
  subnetName: name,
  subnetId: subnet.id!,
  resourceGroup,
  virtualNetwork: vnet,
  addressPrefix: subnet.addressPrefix ?? subnet.addressPrefixes?.[0] ?? "",
});

export const SubnetProvider = () =>
  Provider.succeed(Subnet, {
    stables: ["name", "subnetName", "subnetId", "resourceGroup", "virtualNetwork"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      for (const [key, current] of [
        ["name", output.name],
        ["resourceGroup", output.resourceGroup],
        ["virtualNetwork", output.virtualNetwork],
      ] as const) {
        if (n[key] === undefined) continue;
        if (typeof n[key] !== "string" || !sameName(n[key] as string, current))
          // Two subnets can't share a name or overlap: delete the old one first.
          return { action: "replace", deleteFirst: true } as const;
      }
      return undefined;
    }),

    // Untagged child resource: deleted with its parent, nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const vnet = output?.virtualNetwork ?? olds.virtualNetwork;
      const name = output?.name ?? (yield* subnetName(id, olds.name));
      const observed = yield* getSubnet(resourceGroup, vnet, name);
      return observed === undefined ? undefined : toAttrs(resourceGroup, vnet, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* networkClient;
      const { resourceGroup, virtualNetwork } = news;
      const name = news.name ?? output?.name ?? (yield* subnetName(id, undefined));
      const desired = desiredSubnet(news);

      const observed = yield* getSubnet(resourceGroup, virtualNetwork, name);
      if (observed !== undefined && subnetView(observed, news) === subnetView(desired, news)) {
        return toAttrs(resourceGroup, virtualNetwork, name, observed);
      }
      // PUT creates or updates. Keep settings this resource doesn't manage
      // (service endpoint policies) as observed.
      const subnet = yield* azure("subnets.createOrUpdate", () =>
        client.subnets.createOrUpdate(resourceGroup, virtualNetwork, name, {
          ...(observed ? { serviceEndpointPolicies: observed.serviceEndpointPolicies, routeTable: observed.routeTable } : {}),
          ...desired,
        }),
      ).pipe(retryBusy);
      return toAttrs(resourceGroup, virtualNetwork, name, subnet);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* networkClient;
      yield* ignoreNotFound(
        azure("subnets.delete", () => client.subnets.delete(output.resourceGroup, output.virtualNetwork, output.name)),
      ).pipe(
        retryBusy,
        retryWhile(hasCode("InUseSubnetCannotBeDeleted", "SubnetHasServiceAssociationLinks"), {
          times: 18,
          spacing: "10 seconds",
        }),
      );
    }),
  });
