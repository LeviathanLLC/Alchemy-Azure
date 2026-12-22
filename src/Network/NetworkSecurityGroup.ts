import type { NetworkSecurityGroup as SdkNsg, SecurityRule } from "@azure/arm-network";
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

export interface SecurityRuleProps {
  /** Unique name of the rule within the group. */
  name: string;
  /** 100-4096; lower numbers are evaluated first. */
  priority: number;
  direction: "Inbound" | "Outbound";
  access: "Allow" | "Deny";
  /** @default "*" */
  protocol?: "Tcp" | "Udp" | "Icmp" | "Esp" | "Ah" | "*";
  /** Source CIDRs or service tags (`Internet`, `VirtualNetwork`, `AzureLoadBalancer`). @default ["*"] */
  sourceAddressPrefixes?: string[];
  /** Source ports or ranges. @default ["*"] */
  sourcePortRanges?: string[];
  /** Destination CIDRs or service tags. @default ["*"] */
  destinationAddressPrefixes?: string[];
  /** Destination ports or ranges, e.g. `["443"]`, `["8000-8100"]`. @default ["*"] */
  destinationPortRanges?: string[];
  /**
   * ARM IDs of application security groups (`Azure.Network.ApplicationSecurityGroup`)
   * as the source, instead of `sourceAddressPrefixes`.
   */
  sourceApplicationSecurityGroupIds?: string[];
  /** ARM IDs of application security groups as the destination, instead of `destinationAddressPrefixes`. */
  destinationApplicationSecurityGroupIds?: string[];
  description?: string;
}

export interface NetworkSecurityGroupProps {
  /** Resource group to create the group in. Changing it replaces the group. */
  resourceGroup: string;
  /** Name of the group. Generated when omitted. Changing it replaces the group. */
  name?: string;
  /**
   * Location; must match the subnets it's attached to. Changing it replaces the group.
   * @default the resource group's location
   */
  location?: string;
  /**
   * Security rules. Alchemy owns the full set: rules not listed are removed.
   * Azure's default rules (allow VNet, allow load balancer, deny all) always
   * apply at priorities 65000+.
   */
  securityRules?: SecurityRuleProps[];
  /** User tags. */
  tags?: Record<string, string>;
}

export interface NetworkSecurityGroupAttributes {
  /** Name of the group. */
  name: string;
  /** ARM ID of the group: pass it as a subnet's `networkSecurityGroupId`. */
  networkSecurityGroupId: string;
  /** Resource group of the group. */
  resourceGroup: string;
  /** Location of the group. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface NetworkSecurityGroup extends Resource<
  "Azure.Network.NetworkSecurityGroup",
  NetworkSecurityGroupProps,
  NetworkSecurityGroupAttributes,
  never,
  Providers
> {}

/**
 * A network security group (`Microsoft.Network/networkSecurityGroups`): a
 * stateful firewall attached to subnets or network interfaces.
 *
 * ### Creating a Security Group
 * **Example:** Allow HTTPS from the internet
 * ```typescript
 * const nsg = yield* Azure.Network.NetworkSecurityGroup("web", {
 *   resourceGroup: group.resourceGroupName,
 *   securityRules: [{
 *     name: "allow-https",
 *     priority: 100,
 *     direction: "Inbound",
 *     access: "Allow",
 *     protocol: "Tcp",
 *     sourceAddressPrefixes: ["Internet"],
 *     destinationPortRanges: ["443"],
 *   }],
 * });
 * ```
 *
 * @resource
 */
export const NetworkSecurityGroup = Resource<NetworkSecurityGroup>("Azure.Network.NetworkSecurityGroup");

const nsgName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 80 });

const getNsg = (resourceGroup: string, name: string) =>
  Effect.flatMap(networkClient, (client) =>
    orUndefinedIfNotFound(
      azure("networkSecurityGroups.get", () => client.networkSecurityGroups.get(resourceGroup, name)),
    ),
  );

/** One-or-many fields: Azure uses the singular field for a single value. */
const oneOrMany = (values: string[] | undefined, single: string, many: string) => {
  const list = values && values.length > 0 ? values : ["*"];
  return list.length === 1 ? { [single]: list[0], [many]: [] } : { [many]: list };
};

const toSdkRule = (rule: SecurityRuleProps): SecurityRule => ({
  name: rule.name,
  priority: rule.priority,
  direction: rule.direction,
  access: rule.access,
  protocol: rule.protocol ?? "*",
  description: rule.description,
  ...(rule.sourceApplicationSecurityGroupIds?.length
    ? { sourceApplicationSecurityGroups: rule.sourceApplicationSecurityGroupIds.map((id) => ({ id })) }
    : oneOrMany(rule.sourceAddressPrefixes, "sourceAddressPrefix", "sourceAddressPrefixes")),
  ...oneOrMany(rule.sourcePortRanges, "sourcePortRange", "sourcePortRanges"),
  ...(rule.destinationApplicationSecurityGroupIds?.length
    ? { destinationApplicationSecurityGroups: rule.destinationApplicationSecurityGroupIds.map((id) => ({ id })) }
    : oneOrMany(rule.destinationAddressPrefixes, "destinationAddressPrefix", "destinationAddressPrefixes")),
  ...oneOrMany(rule.destinationPortRanges, "destinationPortRange", "destinationPortRanges"),
});

const both = (single: string | undefined, many: string[] | undefined) =>
  [...(single ? [single] : []), ...(many ?? [])].sort();

/** Rules normalized for comparison. */
export const rulesView = (rules: SecurityRule[] | undefined) =>
  JSON.stringify(
    (rules ?? [])
      .map((r) => ({
        name: r.name?.toLowerCase(),
        priority: r.priority,
        direction: r.direction,
        access: r.access,
        protocol: r.protocol,
        description: r.description ?? null,
        src: both(r.sourceAddressPrefix, r.sourceAddressPrefixes),
        srcPorts: both(r.sourcePortRange, r.sourcePortRanges),
        dst: both(r.destinationAddressPrefix, r.destinationAddressPrefixes),
        dstPorts: both(r.destinationPortRange, r.destinationPortRanges),
        srcAsgs: (r.sourceApplicationSecurityGroups ?? []).map((g) => (g.id ?? "").toLowerCase()).sort(),
        dstAsgs: (r.destinationApplicationSecurityGroups ?? []).map((g) => (g.id ?? "").toLowerCase()).sort(),
      }))
      .sort((a, b) => (a.name ?? "").localeCompare(b.name ?? "")),
  );

const toAttrs = (resourceGroup: string, name: string, nsg: SdkNsg): NetworkSecurityGroupAttributes => ({
  name,
  networkSecurityGroupId: nsg.id!,
  resourceGroup,
  location: nsg.location ?? "",
  tags: userTags(nsg.tags),
});

export const NetworkSecurityGroupProvider = () =>
  Provider.succeed(NetworkSecurityGroup, {
    stables: ["name", "networkSecurityGroupId", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds);
    }),

    list: () =>
      listOwned(
        "Microsoft.Network/networkSecurityGroups",
        (r) =>
          getNsg(r.resourceGroup, r.name).pipe(
            Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o)),
          )
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* nsgName(id, olds.name));
      const observed = yield* getNsg(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Network");
      const client = yield* networkClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* nsgName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const securityRules = (news.securityRules ?? []).map(toSdkRule);

      let observed = yield* getNsg(resourceGroup, name);
      if (observed === undefined || rulesView(observed.securityRules) !== rulesView(securityRules)) {
        const location = yield* resolveLocation(resourceGroup, news.location, observed?.location ?? output?.location);
        observed = yield* azure("networkSecurityGroups.createOrUpdate", () =>
          client.networkSecurityGroups.createOrUpdate(resourceGroup, name, { location, tags, securityRules }),
        );
      } else if (tagsDiffer(observed.tags, tags)) {
        observed = yield* azure("networkSecurityGroups.updateTags", () =>
          client.networkSecurityGroups.updateTags(resourceGroup, name, { tags }),
        );
      }
      return toAttrs(resourceGroup, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* networkClient;
      yield* ignoreNotFound(
        azure("networkSecurityGroups.delete", () =>
          client.networkSecurityGroups.delete(output.resourceGroup, output.name),
        ),
      );
    }),
  });
