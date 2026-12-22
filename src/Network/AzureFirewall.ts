import type { AzureFirewall as SdkAzureFirewall } from "@azure/arm-network";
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
import { listOwned } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { networkClient } from "./Client.ts";
import { lower, retryBusy, retryInternalError, retryInUse, sorted } from "./internal/Gateways.ts";

export interface AzureFirewallProps {
  /** Resource group to create the firewall in. Changing it replaces the firewall. */
  resourceGroup: string;
  /** Name of the firewall. Generated when omitted. Changing it replaces the firewall. */
  name?: string;
  /**
   * Location of the firewall. Changing it replaces the firewall.
   * @default the resource group's location
   */
  location?: string;
  /**
   * Tier. Must match the policy's tier. Basic needs a management subnet and
   * IP (`managementSubnetId`, `managementPublicIpAddressId`). Changing it
   * replaces the firewall.
   * @default "Standard"
   */
  tier?: "Basic" | "Standard" | "Premium";
  /**
   * ARM ID of the firewall policy. Pass a rule collection group's
   * `firewallPolicyId` (rather than the policy's) so the firewall is created
   * after its rules: Azure faults a firewall created while its policy is
   * being written.
   */
  firewallPolicyId: string;
  /** ARM ID of the network's `AzureFirewallSubnet` (at least /26). Changing it replaces the firewall. */
  subnetId: string;
  /** ARM IDs of Standard public IPs; the first is attached with the subnet. At least one. */
  publicIpAddressIds: string[];
  /** ARM ID of the `AzureFirewallManagementSubnet` (/26): required for Basic. Changing it replaces the firewall. */
  managementSubnetId?: string;
  /** ARM ID of the management public IP: required for Basic. */
  managementPublicIpAddressId?: string;
  /** Availability zones, e.g. `["1","2","3"]`. Changing them replaces the firewall. */
  zones?: string[];
  /** User tags. */
  tags?: Record<string, string>;
}

export interface AzureFirewallAttributes {
  /** Name of the firewall. */
  name: string;
  /** ARM ID of the firewall. */
  firewallId: string;
  /**
   * Private IP of the firewall in its subnet: the next hop for a route
   * table's `VirtualAppliance` routes.
   */
  privateIpAddress: string;
  /** Resource group of the firewall. */
  resourceGroup: string;
  /** Location of the firewall. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface AzureFirewall extends Resource<
  "Azure.Network.AzureFirewall",
  AzureFirewallProps,
  AzureFirewallAttributes,
  never,
  Providers
> {}

/**
 * An Azure Firewall (`Microsoft.Network/azureFirewalls`) in a virtual
 * network, enforcing a firewall policy. Route subnets' egress through it
 * with a route table whose next hop is `privateIpAddress`. Bills by the
 * hour from creation; creating or deleting one takes several minutes.
 *
 * ### Creating a Firewall
 * **Example:** Basic firewall and a default route through it
 * ```typescript
 * const policy = yield* Azure.Network.FirewallPolicy("egress", { resourceGroup, tier: "Basic" });
 * const rules = yield* Azure.Network.FirewallRuleCollectionGroup("egress", { resourceGroup, firewallPolicy: policy.name, ... });
 * const fw = yield* Azure.Network.AzureFirewall("hub", {
 *   resourceGroup,
 *   tier: "Basic",
 *   firewallPolicyId: rules.firewallPolicyId,
 *   subnetId: firewallSubnet.subnetId,
 *   publicIpAddressIds: [ip.publicIpAddressId],
 *   managementSubnetId: managementSubnet.subnetId,
 *   managementPublicIpAddressId: managementIp.publicIpAddressId,
 * });
 * const routes = yield* Azure.Network.RouteTable("via-firewall", {
 *   resourceGroup,
 *   routes: [{ name: "default", addressPrefix: "0.0.0.0/0", nextHopType: "VirtualAppliance",
 *              nextHopIpAddress: fw.privateIpAddress }],
 * });
 * ```
 *
 * @resource
 */
export const AzureFirewall = Resource<AzureFirewall>("Azure.Network.AzureFirewall");

const firewallName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 56 });

const getFirewall = (resourceGroup: string, name: string) =>
  Effect.flatMap(networkClient, (client) =>
    orUndefinedIfNotFound(azure("azureFirewalls.get", () => client.azureFirewalls.get(resourceGroup, name))),
  );

const view = (f: SdkAzureFirewall) =>
  JSON.stringify({
    tier: f.sku?.tier ?? "Standard",
    policy: lower(f.firewallPolicy?.id),
    subnet: lower((f.ipConfigurations ?? []).find((c) => c.subnet?.id)?.subnet?.id),
    // The order matters only for the first (subnet) configuration.
    firstIp: lower((f.ipConfigurations ?? []).find((c) => c.subnet?.id)?.publicIPAddress?.id),
    ips: sorted((f.ipConfigurations ?? []).map((c) => c.publicIPAddress?.id ?? "")),
    managementSubnet: lower(f.managementIpConfiguration?.subnet?.id),
    managementIp: lower(f.managementIpConfiguration?.publicIPAddress?.id),
    zones: sorted(f.zones),
  });

const desiredFirewall = (news: AzureFirewallProps): SdkAzureFirewall => ({
  sku: { name: "AZFW_VNet", tier: news.tier ?? "Standard" },
  firewallPolicy: { id: news.firewallPolicyId },
  ipConfigurations: news.publicIpAddressIds.map((ip, i) => ({
    name: `ipconfig${i + 1}`,
    publicIPAddress: { id: ip },
    ...(i === 0 ? { subnet: { id: news.subnetId } } : {}),
  })),
  ...(news.managementSubnetId
    ? {
        managementIpConfiguration: {
          name: "management",
          subnet: { id: news.managementSubnetId },
          publicIPAddress: news.managementPublicIpAddressId ? { id: news.managementPublicIpAddressId } : undefined,
        },
      }
    : {}),
  ...(news.zones?.length ? { zones: news.zones } : {}),
});

const toAttrs = (resourceGroup: string, name: string, f: SdkAzureFirewall): AzureFirewallAttributes => ({
  name,
  firewallId: f.id!,
  privateIpAddress: (f.ipConfigurations ?? []).find((c) => c.privateIPAddress)?.privateIPAddress ?? "",
  resourceGroup,
  location: f.location ?? "",
  tags: userTags(f.tags),
});

export const AzureFirewallProvider = () =>
  Provider.succeed(AzureFirewall, {
    stables: ["name", "firewallId", "privateIpAddress", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, ["tier", "subnetId", "managementSubnetId", "zones"]);
    }),

    list: () =>
      listOwned("Microsoft.Network/azureFirewalls", (r) =>
        getFirewall(r.resourceGroup, r.name).pipe(Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o))),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* firewallName(id, olds.name));
      const observed = yield* getFirewall(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Network");
      const client = yield* networkClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* firewallName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const desired = desiredFirewall(news);

      let observed = yield* getFirewall(resourceGroup, name);
      if (observed === undefined || view(observed) !== view(desired)) {
        const location = yield* resolveLocation(resourceGroup, news.location, observed?.location ?? output?.location);
        observed = yield* azure("azureFirewalls.createOrUpdate", () =>
          client.azureFirewalls.createOrUpdate(resourceGroup, name, { location, tags, ...desired }),
        ).pipe(retryBusy, retryInternalError);
      } else if (tagsDiffer(observed.tags, tags)) {
        observed = yield* azure("azureFirewalls.updateTags", () =>
          client.azureFirewalls.updateTags(resourceGroup, name, { tags }),
        ).pipe(retryBusy);
      }
      return toAttrs(resourceGroup, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* networkClient;
      yield* ignoreNotFound(
        azure("azureFirewalls.delete", () => client.azureFirewalls.delete(output.resourceGroup, output.name)),
      ).pipe(retryInUse());
    }),
  });
