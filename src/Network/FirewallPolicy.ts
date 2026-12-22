import type {
  FirewallPolicy as SdkFirewallPolicy,
  FirewallPolicyRuleCollectionGroup as SdkRuleCollectionGroup,
} from "@azure/arm-network";
import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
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
  sameName,
  tagsDiffer,
  userTags,
} from "../Arm.ts";
import { armDiff } from "../internal/Diff.ts";
import { listNone, listOwned } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { networkClient } from "./Client.ts";
import { byName, lower, retryBusy, retryInUse, sorted } from "./internal/Gateways.ts";

// ---------------------------------------------------------------------------
// FirewallPolicy
// ---------------------------------------------------------------------------

export interface FirewallPolicyProps {
  /** Resource group to create the policy in. Changing it replaces the policy. */
  resourceGroup: string;
  /** Name of the policy. Generated when omitted. Changing it replaces the policy. */
  name?: string;
  /**
   * Location of the policy. Changing it replaces the policy.
   * @default the resource group's location
   */
  location?: string;
  /**
   * Tier: must match the tier of the firewalls that use the policy. Changing
   * it replaces the policy.
   * @default "Standard"
   */
  tier?: "Basic" | "Standard" | "Premium";
  /** Threat intelligence filtering. Basic supports `"Alert"` only. @default "Alert" */
  threatIntelMode?: "Alert" | "Deny" | "Off";
  /** DNS settings (Standard and Premium): custom servers and the DNS proxy, needed for FQDNs in network rules. */
  dnsSettings?: { servers?: string[]; enableProxy?: boolean };
  /** ARM ID of a parent policy whose rules this one inherits. */
  basePolicyId?: string;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface FirewallPolicyAttributes {
  /** Name of the policy. */
  name: string;
  /** ARM ID of the policy: pass it to `Azure.Network.AzureFirewall`'s `firewallPolicyId`. */
  firewallPolicyId: string;
  /** Tier of the policy. */
  tier: string;
  /** Resource group of the policy. */
  resourceGroup: string;
  /** Location of the policy. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface FirewallPolicy extends Resource<
  "Azure.Network.FirewallPolicy",
  FirewallPolicyProps,
  FirewallPolicyAttributes,
  never,
  Providers
> {}

/**
 * An Azure Firewall policy (`Microsoft.Network/firewallPolicies`): the
 * settings and rules a firewall enforces. Rules live in
 * `Azure.Network.FirewallRuleCollectionGroup`s attached to the policy.
 *
 * ### Creating a Policy
 * **Example:** Basic policy for a Basic firewall
 * ```typescript
 * const policy = yield* Azure.Network.FirewallPolicy("egress", { resourceGroup, tier: "Basic" });
 * ```
 *
 * @resource
 */
export const FirewallPolicy = Resource<FirewallPolicy>("Azure.Network.FirewallPolicy");

const policyName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 80 });

const getPolicy = (resourceGroup: string, name: string) =>
  Effect.flatMap(networkClient, (client) =>
    orUndefinedIfNotFound(azure("firewallPolicies.get", () => client.firewallPolicies.get(resourceGroup, name))),
  );

const policyView = (p: SdkFirewallPolicy) =>
  JSON.stringify({
    tier: p.sku?.tier ?? "Standard",
    threatIntel: p.threatIntelMode ?? "Alert",
    dnsServers: p.sku?.tier === "Basic" ? [] : sorted(p.dnsSettings?.servers),
    dnsProxy: p.sku?.tier === "Basic" ? false : (p.dnsSettings?.enableProxy ?? false),
    base: lower(p.basePolicy?.id),
  });

const desiredPolicy = (news: FirewallPolicyProps): SdkFirewallPolicy => {
  const tier = news.tier ?? "Standard";
  return {
    sku: { tier },
    threatIntelMode: news.threatIntelMode ?? "Alert",
    ...(tier === "Basic" ? {} : { dnsSettings: { servers: news.dnsSettings?.servers ?? [], enableProxy: news.dnsSettings?.enableProxy ?? false } }),
    ...(news.basePolicyId ? { basePolicy: { id: news.basePolicyId } } : {}),
  };
};

const policyAttrs = (resourceGroup: string, name: string, p: SdkFirewallPolicy): FirewallPolicyAttributes => ({
  name,
  firewallPolicyId: p.id!,
  tier: p.sku?.tier ?? "Standard",
  resourceGroup,
  location: p.location ?? "",
  tags: userTags(p.tags),
});

export const FirewallPolicyProvider = () =>
  Provider.succeed(FirewallPolicy, {
    stables: ["name", "firewallPolicyId", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, ["tier"]);
    }),

    list: () =>
      listOwned("Microsoft.Network/firewallPolicies", (r) =>
        getPolicy(r.resourceGroup, r.name).pipe(Effect.map((o) => o && policyAttrs(r.resourceGroup, r.name, o))),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* policyName(id, olds.name));
      const observed = yield* getPolicy(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = policyAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Network");
      const client = yield* networkClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* policyName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const desired = desiredPolicy(news);

      let observed = yield* getPolicy(resourceGroup, name);
      if (observed === undefined || policyView(observed) !== policyView(desired)) {
        const location = yield* resolveLocation(resourceGroup, news.location, observed?.location ?? output?.location);
        observed = yield* azure("firewallPolicies.createOrUpdate", () =>
          client.firewallPolicies.createOrUpdate(resourceGroup, name, { location, tags, ...desired }),
        ).pipe(retryBusy);
      } else if (tagsDiffer(observed.tags, tags)) {
        observed = yield* azure("firewallPolicies.updateTags", () =>
          client.firewallPolicies.updateTags(resourceGroup, name, { tags }),
        ).pipe(retryBusy);
      }
      return policyAttrs(resourceGroup, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* networkClient;
      // A policy can't be deleted while a firewall still uses it.
      yield* ignoreNotFound(
        azure("firewallPolicies.delete", () => client.firewallPolicies.delete(output.resourceGroup, output.name)),
      ).pipe(retryInUse("FirewallPolicyInUse", "InUseFirewallPolicyCannotBeDeleted", "Conflict"));
    }),
  });

// ---------------------------------------------------------------------------
// FirewallRuleCollectionGroup
// ---------------------------------------------------------------------------

/** A network (layer 4) rule. */
export interface FirewallNetworkRule {
  ruleType: "NetworkRule";
  name: string;
  description?: string;
  /** e.g. `["TCP"]`, `["UDP"]`, `["Any"]`. */
  ipProtocols: Array<"TCP" | "UDP" | "ICMP" | "Any">;
  sourceAddresses?: string[];
  sourceIpGroups?: string[];
  destinationAddresses?: string[];
  destinationIpGroups?: string[];
  /** FQDNs: need the DNS proxy on the policy. */
  destinationFqdns?: string[];
  /** e.g. `["443"]`, `["1000-2000"]`, `["*"]`. */
  destinationPorts: string[];
}

/** An application (layer 7, FQDN-based) rule. */
export interface FirewallApplicationRule {
  ruleType: "ApplicationRule";
  name: string;
  description?: string;
  /** e.g. `[{ protocolType: "Https", port: 443 }]`. */
  protocols: Array<{ protocolType: "Http" | "Https" | "Mssql"; port: number }>;
  sourceAddresses?: string[];
  sourceIpGroups?: string[];
  targetFqdns?: string[];
  /** FQDN tags such as `"WindowsUpdate"`. */
  fqdnTags?: string[];
  /** Web categories (Standard and Premium). */
  webCategories?: string[];
}

/** A destination NAT rule: inbound traffic to the firewall's public IP, forwarded. */
export interface FirewallNatRule {
  ruleType: "NatRule";
  name: string;
  description?: string;
  ipProtocols: Array<"TCP" | "UDP">;
  sourceAddresses?: string[];
  sourceIpGroups?: string[];
  /** The firewall's public IP. */
  destinationAddresses: string[];
  destinationPorts: string[];
  translatedAddress?: string;
  translatedFqdn?: string;
  translatedPort: string;
}

export interface FirewallFilterRuleCollection {
  kind: "Filter";
  name: string;
  /** 100-65000, lower first. */
  priority: number;
  action: "Allow" | "Deny";
  rules: Array<FirewallNetworkRule | FirewallApplicationRule>;
}

export interface FirewallNatRuleCollection {
  kind: "Nat";
  name: string;
  /** 100-65000, lower first. */
  priority: number;
  rules: FirewallNatRule[];
}

export interface FirewallRuleCollectionGroupProps {
  /** Resource group of the policy. Changing it replaces the group. */
  resourceGroup: string;
  /** Name of the firewall policy. Changing it replaces the group. */
  firewallPolicy: string;
  /** Name of the group. Generated when omitted. Changing it replaces the group. */
  name?: string;
  /** 100-65000: groups are processed in priority order. */
  priority: number;
  /** Rule collections: the group's complete list. */
  ruleCollections: Array<FirewallFilterRuleCollection | FirewallNatRuleCollection>;
}

export interface FirewallRuleCollectionGroupAttributes {
  /** Name of the group. */
  name: string;
  /** ARM ID of the group. */
  ruleCollectionGroupId: string;
  /**
   * ARM ID of the policy. Pass this (rather than the policy's own ID) to
   * `Azure.Network.AzureFirewall` so the firewall waits for the rules.
   */
  firewallPolicyId: string;
  /** Resource group of the policy. */
  resourceGroup: string;
  /** Name of the firewall policy. */
  firewallPolicy: string;
}

export interface FirewallRuleCollectionGroup extends Resource<
  "Azure.Network.FirewallRuleCollectionGroup",
  FirewallRuleCollectionGroupProps,
  FirewallRuleCollectionGroupAttributes,
  never,
  Providers
> {}

/**
 * A rule collection group of a firewall policy
 * (`Microsoft.Network/firewallPolicies/ruleCollectionGroups`): network,
 * application and DNAT rule collections, managed as a whole. Writes to one
 * policy are serialized; the provider waits its turn.
 *
 * ### Allowing Egress
 * **Example:** Allow HTTPS to a few sites and DNS to Azure
 * ```typescript
 * yield* Azure.Network.FirewallRuleCollectionGroup("egress", {
 *   resourceGroup,
 *   firewallPolicy: policy.name,
 *   priority: 200,
 *   ruleCollections: [
 *     {
 *       kind: "Filter", name: "allow-web", priority: 100, action: "Allow",
 *       rules: [{ ruleType: "ApplicationRule", name: "github", protocols: [{ protocolType: "Https", port: 443 }],
 *                 sourceAddresses: ["10.0.0.0/16"], targetFqdns: ["github.com", "*.github.com"] }],
 *     },
 *     {
 *       kind: "Filter", name: "allow-dns", priority: 110, action: "Allow",
 *       rules: [{ ruleType: "NetworkRule", name: "dns", ipProtocols: ["UDP"], sourceAddresses: ["10.0.0.0/16"],
 *                 destinationAddresses: ["168.63.129.16"], destinationPorts: ["53"] }],
 *     },
 *   ],
 * });
 * ```
 *
 * @resource
 */
export const FirewallRuleCollectionGroup = Resource<FirewallRuleCollectionGroup>(
  "Azure.Network.FirewallRuleCollectionGroup",
);

const groupName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 80 });

const getGroup = (resourceGroup: string, policy: string, name: string) =>
  Effect.flatMap(networkClient, (client) =>
    orUndefinedIfNotFound(
      azure("firewallPolicyRuleCollectionGroups.get", () =>
        client.firewallPolicyRuleCollectionGroups.get(resourceGroup, policy, name),
      ),
    ),
  );

const desiredGroup = (news: FirewallRuleCollectionGroupProps): SdkRuleCollectionGroup => ({
  priority: news.priority,
  ruleCollections: news.ruleCollections.map((c) =>
    c.kind === "Nat"
      ? {
          ruleCollectionType: "FirewallPolicyNatRuleCollection" as const,
          name: c.name,
          priority: c.priority,
          action: { type: "DNAT" },
          rules: c.rules.map((r) => ({ ...r })),
        }
      : {
          ruleCollectionType: "FirewallPolicyFilterRuleCollection" as const,
          name: c.name,
          priority: c.priority,
          action: { type: c.action },
          rules: c.rules.map((r) => ({ ...r })),
        },
  ),
});

/** Normalized rules: Azure returns every list field, empty when unset. */
const ruleView = (r: Record<string, any>) => {
  const list = (key: string) => sorted(r[key] as string[] | undefined);
  const base = { name: lower(r.name), type: r.ruleType, description: r.description ?? "" };
  if (r.ruleType === "ApplicationRule") {
    return {
      ...base,
      protocols: ((r.protocols ?? []) as Array<{ protocolType?: string; port?: number }>)
        .map((p) => `${lower(p.protocolType)}:${p.port ?? ""}`)
        .sort(),
      sourceAddresses: list("sourceAddresses"),
      sourceIpGroups: list("sourceIpGroups"),
      targetFqdns: list("targetFqdns"),
      fqdnTags: list("fqdnTags"),
      webCategories: list("webCategories"),
    };
  }
  return {
    ...base,
    ipProtocols: list("ipProtocols"),
    sourceAddresses: list("sourceAddresses"),
    sourceIpGroups: list("sourceIpGroups"),
    destinationAddresses: list("destinationAddresses"),
    ...(r.ruleType === "NetworkRule"
      ? { destinationIpGroups: list("destinationIpGroups"), destinationFqdns: list("destinationFqdns") }
      : { translatedAddress: r.translatedAddress ?? "", translatedFqdn: r.translatedFqdn ?? "", translatedPort: r.translatedPort ?? "" }),
    destinationPorts: list("destinationPorts"),
  };
};

const groupView = (g: SdkRuleCollectionGroup) =>
  JSON.stringify({
    priority: g.priority,
    collections: byName(
      ((g.ruleCollections ?? []) as Array<Record<string, any>>).map((c) => ({
        name: lower(c.name),
        type: c.ruleCollectionType,
        priority: c.priority,
        action: c.action?.type ?? "",
        rules: byName(((c.rules ?? []) as Array<Record<string, any>>).map(ruleView)),
      })),
    ),
  });

const groupAttrs = (
  resourceGroup: string,
  policy: string,
  name: string,
  g: SdkRuleCollectionGroup,
): FirewallRuleCollectionGroupAttributes => ({
  name,
  ruleCollectionGroupId: g.id!,
  firewallPolicyId: g.id!.replace(/\/ruleCollectionGroups\/[^/]+$/i, ""),
  resourceGroup,
  firewallPolicy: policy,
});

export const FirewallRuleCollectionGroupProvider = () =>
  Provider.succeed(FirewallRuleCollectionGroup, {
    stables: ["name", "ruleCollectionGroupId", "firewallPolicyId", "resourceGroup", "firewallPolicy"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      const pinned = typeof n.name === "string";
      for (const [key, current] of [
        ["name", output.name],
        ["resourceGroup", output.resourceGroup],
        ["firewallPolicy", output.firewallPolicy],
      ] as const) {
        if (n[key] === undefined) continue;
        if (!isResolved(n[key]) || !sameName(n[key] as string, current))
          return { action: "replace", deleteFirst: pinned } as const;
      }
      return undefined;
    }),

    // A child of its policy: deleted with it, untagged, nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const policy = output?.firewallPolicy ?? olds.firewallPolicy;
      const name = output?.name ?? (yield* groupName(id, olds.name));
      const observed = yield* getGroup(resourceGroup, policy, name);
      return observed === undefined ? undefined : groupAttrs(resourceGroup, policy, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* networkClient;
      const { resourceGroup, firewallPolicy } = news;
      const name = news.name ?? output?.name ?? (yield* groupName(id, undefined));
      const desired = desiredGroup(news);

      let observed = yield* getGroup(resourceGroup, firewallPolicy, name);
      if (observed === undefined || groupView(observed) !== groupView(desired)) {
        observed = yield* azure("firewallPolicyRuleCollectionGroups.createOrUpdate", () =>
          client.firewallPolicyRuleCollectionGroups.createOrUpdate(resourceGroup, firewallPolicy, name, desired),
        ).pipe(retryBusy);
      }
      return groupAttrs(resourceGroup, firewallPolicy, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* networkClient;
      yield* ignoreNotFound(
        azure("firewallPolicyRuleCollectionGroups.delete", () =>
          client.firewallPolicyRuleCollectionGroups.delete(output.resourceGroup, output.firewallPolicy, output.name),
        ),
      ).pipe(retryBusy);
    }),
  });
