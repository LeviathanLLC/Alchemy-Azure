import type { PrivateLinkService as SdkPls } from "@azure/arm-network";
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

export interface PrivateLinkServiceProps {
  /** Resource group to create the service in. Changing it replaces it. */
  resourceGroup: string;
  /** Name of the service. Generated when omitted. Changing it replaces it. */
  name?: string;
  /**
   * Location of the service: the load balancer's. Changing it replaces it.
   * @default the resource group's location
   */
  location?: string;
  /** ARM IDs of internal Standard load balancer frontends (`LoadBalancer.frontendIds`). */
  loadBalancerFrontendIds: string[];
  /**
   * ARM ID of the subnet for the service's NAT IP. The subnet needs
   * `privateLinkServiceNetworkPolicies: "Disabled"`.
   */
  subnetId: string;
  /** Subscription IDs allowed to request a private endpoint to the service. @default none (approval by alias only) */
  visibilitySubscriptions?: string[];
  /** Subscription IDs whose private endpoints are approved automatically. @default none */
  autoApprovalSubscriptions?: string[];
  /** FQDNs consumers should use for the service. */
  fqdns?: string[];
  /** Prepend the PROXY protocol v2 header with the consumer's link ID. @default false */
  enableProxyProtocol?: boolean;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface PrivateLinkServiceAttributes {
  /** Name of the service. */
  name: string;
  /** ARM ID of the service: a private endpoint's `privateLinkServiceId`. */
  privateLinkServiceId: string;
  /** Globally unique alias consumers in other tenants can request a private endpoint with. */
  alias: string;
  /** Resource group of the service. */
  resourceGroup: string;
  /** Location of the service. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface PrivateLinkService extends Resource<
  "Azure.Network.PrivateLinkService",
  PrivateLinkServiceProps,
  PrivateLinkServiceAttributes,
  never,
  Providers
> {}

/**
 * A Private Link service (`Microsoft.Network/privateLinkServices`): your own
 * service behind an internal load balancer, reachable from other networks,
 * subscriptions and tenants through private endpoints.
 *
 * ### Publishing a Service
 * **Example:** Expose an internal load balancer to another subscription
 * ```typescript
 * const pls = yield* Azure.Network.PrivateLinkService("api", {
 *   resourceGroup,
 *   loadBalancerFrontendIds: [lb.frontendIds.internal],
 *   subnetId: plsSubnet.subnetId,
 *   visibilitySubscriptions: [consumerSubscriptionId],
 *   autoApprovalSubscriptions: [consumerSubscriptionId],
 * });
 * ```
 *
 * @resource
 */
export const PrivateLinkService = Resource<PrivateLinkService>("Azure.Network.PrivateLinkService");

const plsName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 80 });

const getPls = (resourceGroup: string, name: string) =>
  Effect.flatMap(networkClient, (client) =>
    orUndefinedIfNotFound(azure("privateLinkServices.get", () => client.privateLinkServices.get(resourceGroup, name))),
  );

const sorted = (xs: Array<string | undefined> | undefined) => (xs ?? []).map((x) => (x ?? "").toLowerCase()).sort();

const view = (p: SdkPls) =>
  JSON.stringify({
    frontends: sorted(p.loadBalancerFrontendIpConfigurations?.map((f) => f.id)),
    subnet: (p.ipConfigurations?.[0]?.subnet?.id ?? "").toLowerCase(),
    visibility: sorted(p.visibility?.subscriptions),
    autoApproval: sorted(p.autoApproval?.subscriptions),
    fqdns: sorted(p.fqdns),
    proxy: p.enableProxyProtocol ?? false,
  });

const toAttrs = (resourceGroup: string, name: string, p: SdkPls): PrivateLinkServiceAttributes => ({
  name,
  privateLinkServiceId: p.id!,
  alias: p.alias ?? "",
  resourceGroup,
  location: p.location ?? "",
  tags: userTags(p.tags),
});

export const PrivateLinkServiceProvider = () =>
  Provider.succeed(PrivateLinkService, {
    stables: ["name", "privateLinkServiceId", "alias", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds);
    }),

    list: () =>
      listOwned("Microsoft.Network/privateLinkServices", (r) =>
        getPls(r.resourceGroup, r.name).pipe(Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o))),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* plsName(id, olds.name));
      const observed = yield* getPls(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Network");
      const client = yield* networkClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* plsName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const desired: SdkPls = {
        loadBalancerFrontendIpConfigurations: news.loadBalancerFrontendIds.map((id) => ({ id })),
        ipConfigurations: [
          { name: "nat", primary: true, privateIPAllocationMethod: "Dynamic", subnet: { id: news.subnetId } },
        ],
        visibility: { subscriptions: news.visibilitySubscriptions ?? [] },
        autoApproval: { subscriptions: news.autoApprovalSubscriptions ?? [] },
        fqdns: news.fqdns ?? [],
        enableProxyProtocol: news.enableProxyProtocol ?? false,
      };

      let observed = yield* getPls(resourceGroup, name);
      if (observed === undefined || view(observed) !== view(desired) || tagsDiffer(observed.tags, tags)) {
        const location = yield* resolveLocation(resourceGroup, news.location, observed?.location ?? output?.location);
        observed = yield* azure("privateLinkServices.createOrUpdate", () =>
          client.privateLinkServices.createOrUpdate(resourceGroup, name, {
            location,
            tags,
            ...desired,
            // Keep the existing NAT IP configuration's name on update.
            ipConfigurations: observed?.ipConfigurations?.length
              ? observed.ipConfigurations.map((c, i) => (i === 0 ? { ...c, subnet: { id: news.subnetId } } : c))
              : desired.ipConfigurations,
          }),
        ).pipe(retryWhile(hasCode("AnotherOperationInProgress", "RetryableError")));
      }
      return toAttrs(resourceGroup, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* networkClient;
      yield* ignoreNotFound(
        azure("privateLinkServices.delete", () => client.privateLinkServices.delete(output.resourceGroup, output.name)),
      );
    }),
  });
