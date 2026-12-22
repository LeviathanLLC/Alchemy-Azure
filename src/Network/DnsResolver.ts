import type {
  DnsForwardingRuleset as SdkRuleset,
  DnsResolver as SdkResolver,
  InboundEndpoint as SdkInbound,
  OutboundEndpoint as SdkOutbound,
} from "@azure/arm-dnsresolver";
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
  sameName,
  tagsDiffer,
  userTags,
} from "../Arm.ts";
import { armDiff } from "../internal/Diff.ts";
import { listOwned } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { dnsResolverClient } from "./Client.ts";

const resolverChildName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 80 });

/** Children of a resolver (endpoints, ruleset links) release it a moment after they go. */
const retryInUse = retryWhile(hasCode("Conflict", "CannotDeleteResource", "ResourceInUse", "AnotherOperationInProgress", "InUse"), {
  times: 18,
  spacing: "10 seconds",
});

const sameIdList = (a: Array<{ id?: string }> | undefined, b: string[]) =>
  JSON.stringify((a ?? []).map((x) => (x.id ?? "").toLowerCase()).sort()) ===
  JSON.stringify(b.map((x) => x.toLowerCase()).sort());

const all = async <T>(it: AsyncIterable<T>) => {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
};

// ---------------------------------------------------------------------------
// DnsResolver

export interface DnsResolverProps {
  /** Resource group to create the resolver in. Changing it replaces it. */
  resourceGroup: string;
  /** Name of the resolver. Generated when omitted. Changing it replaces it. */
  name?: string;
  /** Location: the network's. Changing it replaces it. @default the resource group's location */
  location?: string;
  /** ARM ID of the virtual network the resolver serves. Changing it replaces it. */
  virtualNetworkId: string;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface DnsResolverAttributes {
  /** Name of the resolver. */
  name: string;
  /** ARM ID of the resolver. */
  dnsResolverId: string;
  /** Resource group of the resolver. */
  resourceGroup: string;
  /** Location of the resolver. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface DnsResolver extends Resource<
  "Azure.Network.DnsResolver",
  DnsResolverProps,
  DnsResolverAttributes,
  never,
  Providers
> {}

/**
 * An Azure DNS Private Resolver (`Microsoft.Network/dnsResolvers`): DNS
 * between Azure and other networks. Inbound endpoints let on-premises DNS
 * servers resolve Azure private zones; outbound endpoints plus a forwarding
 * ruleset send queries for other domains to DNS servers elsewhere. Each
 * endpoint is billed hourly.
 *
 * ### Hybrid DNS
 * **Example:** Resolve `corp.example` on premises, and Azure private zones from there
 * ```typescript
 * const resolver = yield* Azure.Network.DnsResolver("dns", { resourceGroup, virtualNetworkId: hub.virtualNetworkId });
 * const inbound = yield* Azure.Network.DnsResolverInboundEndpoint("in", {
 *   resourceGroup, dnsResolver: resolver.name, subnetId: inboundSubnet.subnetId,
 * });
 * const outbound = yield* Azure.Network.DnsResolverOutboundEndpoint("out", {
 *   resourceGroup, dnsResolver: resolver.name, subnetId: outboundSubnet.subnetId,
 * });
 * yield* Azure.Network.DnsForwardingRuleset("corp", {
 *   resourceGroup,
 *   outboundEndpointIds: [outbound.outboundEndpointId],
 *   rules: [{ name: "corp", domainName: "corp.example.", targets: [{ ipAddress: "192.168.0.10" }] }],
 *   virtualNetworkIds: [hub.virtualNetworkId, spoke.virtualNetworkId],
 * });
 * // inbound.privateIpAddress: point the on-premises conditional forwarders here.
 * ```
 *
 * The endpoint subnets must be delegated to `Microsoft.Network/dnsResolvers` (/28 or larger).
 *
 * @resource
 */
export const DnsResolver = Resource<DnsResolver>("Azure.Network.DnsResolver");

const getResolver = (resourceGroup: string, name: string) =>
  Effect.flatMap(dnsResolverClient, (client) =>
    orUndefinedIfNotFound(azure("dnsResolvers.get", () => client.dnsResolvers.get(resourceGroup, name))),
  );

const resolverAttrs = (resourceGroup: string, name: string, r: SdkResolver): DnsResolverAttributes => ({
  name,
  dnsResolverId: r.id!,
  resourceGroup,
  location: r.location,
  tags: userTags(r.tags),
});

export const DnsResolverProvider = () =>
  Provider.succeed(DnsResolver, {
    stables: ["name", "dnsResolverId", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, ["virtualNetworkId"]);
    }),

    list: () =>
      listOwned("Microsoft.Network/dnsResolvers", (r) =>
        getResolver(r.resourceGroup, r.name).pipe(Effect.map((o) => o && resolverAttrs(r.resourceGroup, r.name, o))),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* resolverChildName(id, olds.name));
      const observed = yield* getResolver(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = resolverAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Network");
      const client = yield* dnsResolverClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* resolverChildName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);

      let observed = yield* getResolver(resourceGroup, name);
      if (observed === undefined) {
        const location = yield* resolveLocation(resourceGroup, news.location, output?.location);
        observed = yield* azure("dnsResolvers.createOrUpdate", () =>
          client.dnsResolvers.beginCreateOrUpdateAndWait(resourceGroup, name, {
            location,
            tags,
            virtualNetwork: { id: news.virtualNetworkId },
          }),
        );
      } else if (tagsDiffer(observed.tags, tags)) {
        observed = yield* azure("dnsResolvers.update", () =>
          client.dnsResolvers.beginUpdateAndWait(resourceGroup, name, { tags }),
        );
      }
      return resolverAttrs(resourceGroup, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* dnsResolverClient;
      // Azure won't delete a resolver with endpoints, and an endpoint still being created when a
      // deploy failed isn't in Alchemy's state: delete whatever endpoints remain first.
      const inbound = yield* orUndefinedIfNotFound(
        azure("inboundEndpoints.list", () => all(client.inboundEndpoints.list(output.resourceGroup, output.name))),
      );
      for (const e of inbound ?? []) {
        yield* ignoreNotFound(
          azure("inboundEndpoints.delete", () =>
            client.inboundEndpoints.beginDeleteAndWait(output.resourceGroup, output.name, e.name!),
          ),
        ).pipe(retryInUse);
      }
      const outbound = yield* orUndefinedIfNotFound(
        azure("outboundEndpoints.list", () => all(client.outboundEndpoints.list(output.resourceGroup, output.name))),
      );
      for (const e of outbound ?? []) {
        yield* ignoreNotFound(
          azure("outboundEndpoints.delete", () =>
            client.outboundEndpoints.beginDeleteAndWait(output.resourceGroup, output.name, e.name!),
          ),
        ).pipe(retryInUse);
      }
      yield* ignoreNotFound(
        azure("dnsResolvers.delete", () => client.dnsResolvers.beginDeleteAndWait(output.resourceGroup, output.name)),
      ).pipe(retryInUse);
    }),
  });

// ---------------------------------------------------------------------------
// Inbound and outbound endpoints

interface EndpointBaseProps {
  /** Resource group of the resolver. Changing it replaces the endpoint. */
  resourceGroup: string;
  /** Name of the resolver. Changing it replaces the endpoint. */
  dnsResolver: string;
  /** Name of the endpoint. Generated when omitted. Changing it replaces it. */
  name?: string;
  /** Location: the resolver's. Changing it replaces it. @default the resource group's location */
  location?: string;
  /** ARM ID of a subnet delegated to `Microsoft.Network/dnsResolvers`. Changing it replaces the endpoint. */
  subnetId: string;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface DnsResolverInboundEndpointProps extends EndpointBaseProps {
  /** Static private IP in the subnet. Changing it replaces the endpoint. @default dynamic */
  privateIpAddress?: string;
}

export interface DnsResolverInboundEndpointAttributes {
  /** Name of the endpoint. */
  name: string;
  /** ARM ID of the endpoint. */
  inboundEndpointId: string;
  /** The IP that other DNS servers forward to. */
  privateIpAddress: string;
  /** Name of the resolver. */
  dnsResolver: string;
  /** Resource group of the resolver. */
  resourceGroup: string;
  /** Location. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface DnsResolverInboundEndpoint extends Resource<
  "Azure.Network.DnsResolverInboundEndpoint",
  DnsResolverInboundEndpointProps,
  DnsResolverInboundEndpointAttributes,
  never,
  Providers
> {}

/**
 * An inbound endpoint of a DNS Private Resolver
 * (`Microsoft.Network/dnsResolvers/inboundEndpoints`): a private IP that
 * answers queries with the network's view of DNS (private zones included).
 * See `Azure.Network.DnsResolver`.
 *
 * @resource
 */
export const DnsResolverInboundEndpoint = Resource<DnsResolverInboundEndpoint>("Azure.Network.DnsResolverInboundEndpoint");

export interface DnsResolverOutboundEndpointProps extends EndpointBaseProps {}

export interface DnsResolverOutboundEndpointAttributes {
  /** Name of the endpoint. */
  name: string;
  /** ARM ID of the endpoint: a forwarding ruleset's `outboundEndpointIds`. */
  outboundEndpointId: string;
  /** Name of the resolver. */
  dnsResolver: string;
  /** Resource group of the resolver. */
  resourceGroup: string;
  /** Location. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface DnsResolverOutboundEndpoint extends Resource<
  "Azure.Network.DnsResolverOutboundEndpoint",
  DnsResolverOutboundEndpointProps,
  DnsResolverOutboundEndpointAttributes,
  never,
  Providers
> {}

/**
 * An outbound endpoint of a DNS Private Resolver
 * (`Microsoft.Network/dnsResolvers/outboundEndpoints`): where forwarded
 * queries leave the network. Used by `Azure.Network.DnsForwardingRuleset`.
 *
 * @resource
 */
export const DnsResolverOutboundEndpoint = Resource<DnsResolverOutboundEndpoint>("Azure.Network.DnsResolverOutboundEndpoint");

const endpointDiff = (news: unknown, output: { name: string; resourceGroup: string; location: string; dnsResolver: string } | undefined, olds: { subnetId: string; privateIpAddress?: string } | undefined) => {
  const placed = armDiff(news as never, output, olds as never, ["subnetId", "privateIpAddress"] as never);
  if (placed !== undefined || output === undefined) return placed;
  const resolver = (news as { dnsResolver?: unknown }).dnsResolver;
  if (resolver !== undefined && (typeof resolver !== "string" || !sameName(resolver, output.dnsResolver)))
    return { action: "replace", deleteFirst: typeof (news as { name?: unknown }).name === "string" } as const;
  return undefined;
};

const getInbound = (resourceGroup: string, resolver: string, name: string) =>
  Effect.flatMap(dnsResolverClient, (client) =>
    orUndefinedIfNotFound(azure("inboundEndpoints.get", () => client.inboundEndpoints.get(resourceGroup, resolver, name))),
  );

const inboundAttrs = (resourceGroup: string, resolver: string, name: string, e: SdkInbound): DnsResolverInboundEndpointAttributes => ({
  name,
  inboundEndpointId: e.id!,
  privateIpAddress: e.ipConfigurations?.[0]?.privateIpAddress ?? "",
  dnsResolver: resolver,
  resourceGroup,
  location: e.location,
  tags: userTags(e.tags),
});

export const DnsResolverInboundEndpointProvider = () =>
  Provider.succeed(DnsResolverInboundEndpoint, {
    stables: ["name", "inboundEndpointId", "privateIpAddress", "dnsResolver", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return endpointDiff(news, output, olds);
    }),

    list: () =>
      listOwned("Microsoft.Network/dnsResolvers/inboundEndpoints", (r) =>
        getInbound(r.resourceGroup, r.parents[0]!, r.name).pipe(
          Effect.map((o) => o && inboundAttrs(r.resourceGroup, r.parents[0]!, r.name, o)),
        ),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const resolver = output?.dnsResolver ?? olds.dnsResolver;
      const name = output?.name ?? (yield* resolverChildName(id, olds.name));
      const observed = yield* getInbound(resourceGroup, resolver, name);
      if (observed === undefined) return undefined;
      const attrs = inboundAttrs(resourceGroup, resolver, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* dnsResolverClient;
      const { resourceGroup, dnsResolver } = news;
      const name = news.name ?? output?.name ?? (yield* resolverChildName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);

      let observed = yield* getInbound(resourceGroup, dnsResolver, name);
      if (observed === undefined) {
        const location = yield* resolveLocation(resourceGroup, news.location, output?.location);
        observed = yield* azure("inboundEndpoints.createOrUpdate", () =>
          client.inboundEndpoints.beginCreateOrUpdateAndWait(resourceGroup, dnsResolver, name, {
            location,
            tags,
            ipConfigurations: [
              {
                subnet: { id: news.subnetId },
                privateIpAddress: news.privateIpAddress,
                privateIpAllocationMethod: news.privateIpAddress ? "Static" : "Dynamic",
              },
            ],
          }),
        );
      } else if (tagsDiffer(observed.tags, tags)) {
        observed = yield* azure("inboundEndpoints.update", () =>
          client.inboundEndpoints.beginUpdateAndWait(resourceGroup, dnsResolver, name, { tags }),
        );
      }
      return inboundAttrs(resourceGroup, dnsResolver, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* dnsResolverClient;
      yield* ignoreNotFound(
        azure("inboundEndpoints.delete", () =>
          client.inboundEndpoints.beginDeleteAndWait(output.resourceGroup, output.dnsResolver, output.name),
        ),
      ).pipe(retryInUse);
    }),
  });

const getOutbound = (resourceGroup: string, resolver: string, name: string) =>
  Effect.flatMap(dnsResolverClient, (client) =>
    orUndefinedIfNotFound(azure("outboundEndpoints.get", () => client.outboundEndpoints.get(resourceGroup, resolver, name))),
  );

const outboundAttrs = (resourceGroup: string, resolver: string, name: string, e: SdkOutbound): DnsResolverOutboundEndpointAttributes => ({
  name,
  outboundEndpointId: e.id!,
  dnsResolver: resolver,
  resourceGroup,
  location: e.location,
  tags: userTags(e.tags),
});

export const DnsResolverOutboundEndpointProvider = () =>
  Provider.succeed(DnsResolverOutboundEndpoint, {
    stables: ["name", "outboundEndpointId", "dnsResolver", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return endpointDiff(news, output, olds);
    }),

    list: () =>
      listOwned("Microsoft.Network/dnsResolvers/outboundEndpoints", (r) =>
        getOutbound(r.resourceGroup, r.parents[0]!, r.name).pipe(
          Effect.map((o) => o && outboundAttrs(r.resourceGroup, r.parents[0]!, r.name, o)),
        ),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const resolver = output?.dnsResolver ?? olds.dnsResolver;
      const name = output?.name ?? (yield* resolverChildName(id, olds.name));
      const observed = yield* getOutbound(resourceGroup, resolver, name);
      if (observed === undefined) return undefined;
      const attrs = outboundAttrs(resourceGroup, resolver, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* dnsResolverClient;
      const { resourceGroup, dnsResolver } = news;
      const name = news.name ?? output?.name ?? (yield* resolverChildName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);

      let observed = yield* getOutbound(resourceGroup, dnsResolver, name);
      if (observed === undefined) {
        const location = yield* resolveLocation(resourceGroup, news.location, output?.location);
        observed = yield* azure("outboundEndpoints.createOrUpdate", () =>
          client.outboundEndpoints.beginCreateOrUpdateAndWait(resourceGroup, dnsResolver, name, {
            location,
            tags,
            subnet: { id: news.subnetId },
          }),
        );
      } else if (tagsDiffer(observed.tags, tags)) {
        observed = yield* azure("outboundEndpoints.update", () =>
          client.outboundEndpoints.beginUpdateAndWait(resourceGroup, dnsResolver, name, { tags }),
        );
      }
      return outboundAttrs(resourceGroup, dnsResolver, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* dnsResolverClient;
      yield* ignoreNotFound(
        azure("outboundEndpoints.delete", () =>
          client.outboundEndpoints.beginDeleteAndWait(output.resourceGroup, output.dnsResolver, output.name),
        ),
      ).pipe(retryInUse);
    }),
  });

// ---------------------------------------------------------------------------
// DnsForwardingRuleset

export interface ForwardingRuleProps {
  /** Unique name of the rule (letters, digits, hyphens, underscores). */
  name: string;
  /** Domain to forward, with a trailing dot: `"corp.example."`, or `"."` for everything else. */
  domainName: string;
  /** DNS servers to forward to. */
  targets: Array<{ ipAddress: string; port?: number }>;
  /** @default true */
  enabled?: boolean;
}

export interface DnsForwardingRulesetProps {
  /** Resource group to create the ruleset in. Changing it replaces it. */
  resourceGroup: string;
  /** Name of the ruleset. Generated when omitted. Changing it replaces it. */
  name?: string;
  /** Location: the outbound endpoints'. Changing it replaces it. @default the resource group's location */
  location?: string;
  /** ARM IDs of the outbound endpoints queries leave through. */
  outboundEndpointIds: string[];
  /** Forwarding rules. The ruleset owns the full list. */
  rules?: ForwardingRuleProps[];
  /** ARM IDs of the virtual networks that use the rules. The ruleset owns the full list. */
  virtualNetworkIds?: string[];
  /** User tags. */
  tags?: Record<string, string>;
}

export interface DnsForwardingRulesetAttributes {
  /** Name of the ruleset. */
  name: string;
  /** ARM ID of the ruleset. */
  rulesetId: string;
  /** Resource group of the ruleset. */
  resourceGroup: string;
  /** Location of the ruleset. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface DnsForwardingRuleset extends Resource<
  "Azure.Network.DnsForwardingRuleset",
  DnsForwardingRulesetProps,
  DnsForwardingRulesetAttributes,
  never,
  Providers
> {}

/**
 * A DNS forwarding ruleset (`Microsoft.Network/dnsForwardingRulesets`) with
 * its rules and virtual network links: queries for the rules' domains from
 * the linked networks go to the rules' DNS servers through the outbound
 * endpoints. See `Azure.Network.DnsResolver`.
 *
 * @resource
 */
export const DnsForwardingRuleset = Resource<DnsForwardingRuleset>("Azure.Network.DnsForwardingRuleset");

const getRuleset = (resourceGroup: string, name: string) =>
  Effect.flatMap(dnsResolverClient, (client) =>
    orUndefinedIfNotFound(azure("dnsForwardingRulesets.get", () => client.dnsForwardingRulesets.get(resourceGroup, name))),
  );

const rulesetAttrs = (resourceGroup: string, name: string, r: SdkRuleset): DnsForwardingRulesetAttributes => ({
  name,
  rulesetId: r.id!,
  resourceGroup,
  location: r.location,
  tags: userTags(r.tags),
});

/** A deterministic link name per network: `<network name>-<hash>`. */
const linkNameFor = (vnetId: string) => {
  const name = vnetId.split("/").filter(Boolean).at(-1) ?? "vnet";
  let h = 0;
  for (const c of vnetId.toLowerCase()) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return `${name.slice(0, 70)}-${h.toString(36)}`;
};

const ruleView = (r: { domainName?: string; targetDnsServers?: Array<{ ipAddress?: string; port?: number }>; forwardingRuleState?: string }) =>
  JSON.stringify({
    domain: (r.domainName ?? "").toLowerCase(),
    targets: (r.targetDnsServers ?? []).map((t) => `${t.ipAddress}:${t.port ?? 53}`),
    state: r.forwardingRuleState ?? "Enabled",
  });

export const DnsForwardingRulesetProvider = () =>
  Provider.succeed(DnsForwardingRuleset, {
    stables: ["name", "rulesetId", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds);
    }),

    list: () =>
      listOwned("Microsoft.Network/dnsForwardingRulesets", (r) =>
        getRuleset(r.resourceGroup, r.name).pipe(Effect.map((o) => o && rulesetAttrs(r.resourceGroup, r.name, o))),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* resolverChildName(id, olds.name));
      const observed = yield* getRuleset(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = rulesetAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Network");
      const client = yield* dnsResolverClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* resolverChildName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);

      // The ruleset itself.
      let observed = yield* getRuleset(resourceGroup, name);
      if (observed === undefined || !sameIdList(observed.dnsResolverOutboundEndpoints, news.outboundEndpointIds)) {
        const location = yield* resolveLocation(resourceGroup, news.location, observed?.location ?? output?.location);
        observed = yield* azure("dnsForwardingRulesets.createOrUpdate", () =>
          client.dnsForwardingRulesets.beginCreateOrUpdateAndWait(resourceGroup, name, {
            location,
            tags,
            dnsResolverOutboundEndpoints: news.outboundEndpointIds.map((id) => ({ id })),
          }),
        );
      } else if (tagsDiffer(observed.tags, tags)) {
        observed = yield* azure("dnsForwardingRulesets.update", () =>
          client.dnsForwardingRulesets.beginUpdateAndWait(resourceGroup, name, { tags }),
        );
      }

      // Rules: upsert the desired, delete the rest.
      const rules = news.rules ?? [];
      const existingRules = yield* azure("forwardingRules.list", () => all(client.forwardingRules.list(resourceGroup, name)));
      for (const rule of rules) {
        const desired = {
          domainName: rule.domainName,
          targetDnsServers: rule.targets.map((t) => ({ ipAddress: t.ipAddress, port: t.port ?? 53 })),
          forwardingRuleState: (rule.enabled ?? true) ? ("Enabled" as const) : ("Disabled" as const),
        };
        const current = existingRules.find((r) => sameName(r.name, rule.name));
        if (current === undefined || ruleView(current) !== ruleView(desired)) {
          yield* azure("forwardingRules.createOrUpdate", () =>
            client.forwardingRules.createOrUpdate(resourceGroup, name, rule.name, desired),
          );
        }
      }
      for (const stale of existingRules.filter((r) => !rules.some((d) => sameName(d.name, r.name)))) {
        yield* ignoreNotFound(
          azure("forwardingRules.delete", () => client.forwardingRules.delete(resourceGroup, name, stale.name!)),
        );
      }

      // Virtual network links: one per desired network, the rest removed.
      const vnetIds = news.virtualNetworkIds ?? [];
      const existingLinks = yield* azure("virtualNetworkLinks.list", () =>
        all(client.virtualNetworkLinks.list(resourceGroup, name)),
      );
      for (const vnetId of vnetIds) {
        if (existingLinks.some((l) => sameName(l.virtualNetwork?.id, vnetId))) continue;
        yield* azure("virtualNetworkLinks.createOrUpdate", () =>
          client.virtualNetworkLinks.beginCreateOrUpdateAndWait(resourceGroup, name, linkNameFor(vnetId), {
            virtualNetwork: { id: vnetId },
          }),
        );
      }
      for (const stale of existingLinks.filter((l) => !vnetIds.some((v) => sameName(v, l.virtualNetwork?.id)))) {
        yield* ignoreNotFound(
          azure("virtualNetworkLinks.delete", () =>
            client.virtualNetworkLinks.beginDeleteAndWait(resourceGroup, name, stale.name!),
          ),
        );
      }
      return rulesetAttrs(resourceGroup, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* dnsResolverClient;
      // Links must go before the ruleset.
      const links = yield* orUndefinedIfNotFound(
        azure("virtualNetworkLinks.list", () => all(client.virtualNetworkLinks.list(output.resourceGroup, output.name))),
      );
      for (const link of links ?? []) {
        yield* ignoreNotFound(
          azure("virtualNetworkLinks.delete", () =>
            client.virtualNetworkLinks.beginDeleteAndWait(output.resourceGroup, output.name, link.name!),
          ),
        );
      }
      yield* ignoreNotFound(
        azure("dnsForwardingRulesets.delete", () =>
          client.dnsForwardingRulesets.beginDeleteAndWait(output.resourceGroup, output.name),
        ),
      ).pipe(retryInUse);
    }),
  });
