import type { LoadBalancer as SdkLoadBalancer } from "@azure/arm-network";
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
  nameOf,
  orUndefinedIfNotFound,
  physicalName,
  resolveLocation,
  retryWhile,
  tagsDiffer,
  userTags,
} from "../Arm.ts";
import { azureEnvironment } from "../Environment.ts";
import { armDiff } from "../internal/Diff.ts";
import { listOwned } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { networkClient } from "./Client.ts";

export interface LoadBalancerFrontendProps {
  /** Unique name of the frontend. */
  name: string;
  /** ARM ID of a Standard public IP: a public frontend. */
  publicIpAddressId?: string;
  /**
   * ARM ID of a subnet: an internal frontend. Members of an internal load
   * balancer's pools must be in the same virtual network.
   */
  subnetId?: string;
  /** Static private IP for an internal frontend. @default dynamic */
  privateIpAddress?: string;
  /** Availability zones of an internal frontend, e.g. `["1","2","3"]`. */
  zones?: string[];
}

export interface LoadBalancerBackendPoolProps {
  /** Unique name of the pool. */
  name: string;
  /**
   * Members by IP address (needs `virtualNetworkId`). Omit for a pool that
   * VMs join through their `loadBalancerBackendPoolIds`.
   */
  addresses?: Array<{ name: string; ipAddress: string }>;
  /** ARM ID of the network the `addresses` are in. */
  virtualNetworkId?: string;
}

export interface LoadBalancerProbeProps {
  /** Unique name of the probe. */
  name: string;
  /** @default "Tcp" */
  protocol?: "Tcp" | "Http" | "Https";
  port: number;
  /** Path for Http/Https probes. @default "/" */
  requestPath?: string;
  /** @default 5 */
  intervalInSeconds?: number;
  /** Consecutive failures before a member is taken out. @default 1 */
  probeThreshold?: number;
}

export interface LoadBalancerRuleProps {
  /** Unique name of the rule. */
  name: string;
  /** Name of the frontend. */
  frontend: string;
  /** Name of the backend pool. */
  backendPool: string;
  /** Name of the health probe. */
  probe?: string;
  /** @default "Tcp" */
  protocol?: "Tcp" | "Udp" | "All";
  /** 0 with protocol `All` for HA ports (internal only). */
  frontendPort: number;
  backendPort: number;
  /** @default 4 */
  idleTimeoutInMinutes?: number;
  /** @default false */
  enableFloatingIp?: boolean;
  /** @default true */
  enableTcpReset?: boolean;
  /** Don't use the frontend IP for backend egress (use an outbound rule or NAT gateway instead). @default true */
  disableOutboundSnat?: boolean;
  /** @default "Default" (5-tuple hash) */
  loadDistribution?: "Default" | "SourceIP" | "SourceIPProtocol";
}

export interface LoadBalancerOutboundRuleProps {
  /** Unique name of the rule. */
  name: string;
  /** Names of the public frontends whose IPs carry egress. */
  frontends: string[];
  /** Name of the backend pool. */
  backendPool: string;
  /** @default "All" */
  protocol?: "Tcp" | "Udp" | "All";
  /** SNAT ports per instance; 0 lets Azure pick. @default 0 */
  allocatedOutboundPorts?: number;
  /** @default 4 */
  idleTimeoutInMinutes?: number;
}

export interface LoadBalancerProps {
  /** Resource group to create the load balancer in. Changing it replaces it. */
  resourceGroup: string;
  /** Name of the load balancer. Generated when omitted. Changing it replaces it. */
  name?: string;
  /**
   * Location of the load balancer. Changing it replaces it.
   * @default the resource group's location
   */
  location?: string;
  /** Frontend IP configurations (at least one). */
  frontends: LoadBalancerFrontendProps[];
  /** Backend pools. */
  backendPools?: LoadBalancerBackendPoolProps[];
  /** Health probes. */
  probes?: LoadBalancerProbeProps[];
  /** Load-balancing rules. */
  rules?: LoadBalancerRuleProps[];
  /** Outbound (SNAT) rules. */
  outboundRules?: LoadBalancerOutboundRuleProps[];
  /** User tags. */
  tags?: Record<string, string>;
}

export interface LoadBalancerAttributes {
  /** Name of the load balancer. */
  name: string;
  /** ARM ID of the load balancer. */
  loadBalancerId: string;
  /** Backend pool ARM IDs by pool name: pass them to a VM's `loadBalancerBackendPoolIds`. */
  backendPoolIds: Record<string, string>;
  /** Frontend IP configuration ARM IDs by frontend name (for a Private Link service). */
  frontendIds: Record<string, string>;
  /** Private IPs of internal frontends, by frontend name. */
  frontendPrivateIpAddresses: Record<string, string>;
  /** Resource group of the load balancer. */
  resourceGroup: string;
  /** Location of the load balancer. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface LoadBalancer extends Resource<
  "Azure.Network.LoadBalancer",
  LoadBalancerProps,
  LoadBalancerAttributes,
  never,
  Providers
> {}

/**
 * A Standard load balancer (`Microsoft.Network/loadBalancers`): layer 4
 * (TCP/UDP) load balancing to VMs, public or internal. Frontends, pools,
 * probes and rules are part of the resource and refer to each other by name.
 *
 * ### Public Load Balancer for VMs
 * **Example:** HTTP to two VMs, with a health probe
 * ```typescript
 * const ip = yield* Azure.Network.PublicIPAddress("lb", { resourceGroup });
 * const lb = yield* Azure.Network.LoadBalancer("web", {
 *   resourceGroup,
 *   frontends: [{ name: "public", publicIpAddressId: ip.publicIpAddressId }],
 *   backendPools: [{ name: "web" }],
 *   probes: [{ name: "http", protocol: "Http", port: 80, requestPath: "/healthz" }],
 *   rules: [{ name: "http", frontend: "public", backendPool: "web", probe: "http", frontendPort: 80, backendPort: 80 }],
 * });
 * yield* Azure.Compute.VirtualMachine("web-1", {
 *   resourceGroup,
 *   subnetId: subnet.subnetId,
 *   sshPublicKey,
 *   loadBalancerBackendPoolIds: [lb.backendPoolIds.web],
 * });
 * ```
 *
 * @resource
 */
export const LoadBalancer = Resource<LoadBalancer>("Azure.Network.LoadBalancer");

const lbName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 80 });

const getLb = (resourceGroup: string, name: string) =>
  Effect.flatMap(networkClient, (client) =>
    orUndefinedIfNotFound(azure("loadBalancers.get", () => client.loadBalancers.get(resourceGroup, name))),
  );

const lower = (s: string | undefined) => (s ?? "").toLowerCase();
const ref = (sub: { id?: string } | undefined) => (sub?.id ? nameOf(sub.id).toLowerCase() : null);
const byName = <T extends { name: string }>(xs: T[]) => [...xs].sort((a, b) => a.name.localeCompare(b.name));

/** The load balancer's managed configuration, normalized; sub-resources referenced by name. */
const view = (lb: SdkLoadBalancer) =>
  JSON.stringify({
    frontends: byName(
      (lb.frontendIPConfigurations ?? []).map((f) => ({
        name: lower(f.name),
        publicIp: lower(f.publicIPAddress?.id),
        subnet: lower(f.subnet?.id),
        privateIp: f.privateIPAllocationMethod === "Static" ? (f.privateIPAddress ?? "") : "",
        zones: [...(f.zones ?? [])].sort(),
      })),
    ),
    pools: byName(
      (lb.backendAddressPools ?? []).map((p) => {
        // Azure also lists NIC members (VMs that joined through their NIC) as addresses:
        // only IP-based members are part of the load balancer's own configuration.
        const byIp = (p.loadBalancerBackendAddresses ?? []).filter((a) => !a.networkInterfaceIPConfiguration?.id);
        return {
          name: lower(p.name),
          addresses: byName(byIp.map((a) => ({ name: lower(a.name), ip: a.ipAddress ?? "" }))),
          vnet: byIp.length > 0 ? lower(p.virtualNetwork?.id ?? byIp[0]?.virtualNetwork?.id) : "",
        };
      }),
    ),
    probes: byName(
      (lb.probes ?? []).map((p) => ({
        name: lower(p.name),
        protocol: p.protocol ?? "Tcp",
        port: p.port ?? 0,
        path: p.protocol === "Tcp" ? null : (p.requestPath ?? "/"),
        interval: p.intervalInSeconds ?? 5,
        threshold: p.probeThreshold ?? 1,
      })),
    ),
    rules: byName(
      (lb.loadBalancingRules ?? []).map((r) => ({
        name: lower(r.name),
        frontend: ref(r.frontendIPConfiguration),
        pool: ref(r.backendAddressPool),
        probe: ref(r.probe),
        protocol: r.protocol ?? "Tcp",
        frontendPort: r.frontendPort ?? 0,
        backendPort: r.backendPort ?? 0,
        idle: r.idleTimeoutInMinutes ?? 4,
        floating: r.enableFloatingIP ?? false,
        tcpReset: r.enableTcpReset ?? false,
        noSnat: r.disableOutboundSnat ?? false,
        distribution: r.loadDistribution ?? "Default",
      })),
    ),
    outbound: byName(
      (lb.outboundRules ?? []).map((r) => ({
        name: lower(r.name),
        frontends: (r.frontendIPConfigurations ?? []).map((f) => ref(f)).sort(),
        pool: ref(r.backendAddressPool),
        protocol: r.protocol ?? "All",
        ports: r.allocatedOutboundPorts ?? 0,
        idle: r.idleTimeoutInMinutes ?? 4,
      })),
    ),
  });

/** The desired load balancer body, with sub-resource references expanded to ARM IDs. */
const desiredLb = (lbId: string, news: LoadBalancerProps): SdkLoadBalancer => {
  const sub = (kind: string, name: string) => ({ id: `${lbId}/${kind}/${name}` });
  return {
    sku: { name: "Standard", tier: "Regional" },
    frontendIPConfigurations: news.frontends.map((f) => ({
      name: f.name,
      publicIPAddress: f.publicIpAddressId ? { id: f.publicIpAddressId } : undefined,
      subnet: f.subnetId ? { id: f.subnetId } : undefined,
      privateIPAddress: f.privateIpAddress,
      privateIPAllocationMethod: f.subnetId ? (f.privateIpAddress ? "Static" : "Dynamic") : undefined,
      zones: f.zones,
    })),
    backendAddressPools: (news.backendPools ?? []).map((p) => ({
      name: p.name,
      ...(p.addresses?.length
        ? {
            loadBalancerBackendAddresses: p.addresses.map((a) => ({
              name: a.name,
              ipAddress: a.ipAddress,
              virtualNetwork: p.virtualNetworkId ? { id: p.virtualNetworkId } : undefined,
            })),
          }
        : {}),
    })),
    probes: (news.probes ?? []).map((p) => ({
      name: p.name,
      protocol: p.protocol ?? "Tcp",
      port: p.port,
      requestPath: (p.protocol ?? "Tcp") === "Tcp" ? undefined : (p.requestPath ?? "/"),
      intervalInSeconds: p.intervalInSeconds ?? 5,
      probeThreshold: p.probeThreshold ?? 1,
    })),
    loadBalancingRules: (news.rules ?? []).map((r) => ({
      name: r.name,
      frontendIPConfiguration: sub("frontendIPConfigurations", r.frontend),
      backendAddressPool: sub("backendAddressPools", r.backendPool),
      probe: r.probe ? sub("probes", r.probe) : undefined,
      protocol: r.protocol ?? "Tcp",
      frontendPort: r.frontendPort,
      backendPort: r.backendPort,
      idleTimeoutInMinutes: r.idleTimeoutInMinutes ?? 4,
      enableFloatingIP: r.enableFloatingIp ?? false,
      enableTcpReset: r.enableTcpReset ?? true,
      disableOutboundSnat: r.disableOutboundSnat ?? true,
      loadDistribution: r.loadDistribution ?? "Default",
    })),
    outboundRules: (news.outboundRules ?? []).map((r) => ({
      name: r.name,
      frontendIPConfigurations: r.frontends.map((f) => sub("frontendIPConfigurations", f)),
      backendAddressPool: sub("backendAddressPools", r.backendPool),
      protocol: r.protocol ?? "All",
      allocatedOutboundPorts: r.allocatedOutboundPorts ?? 0,
      idleTimeoutInMinutes: r.idleTimeoutInMinutes ?? 4,
      enableTcpReset: true,
    })),
  };
};

const toAttrs = (resourceGroup: string, name: string, lb: SdkLoadBalancer): LoadBalancerAttributes => ({
  name,
  loadBalancerId: lb.id!,
  backendPoolIds: Object.fromEntries((lb.backendAddressPools ?? []).map((p) => [p.name!, p.id!])),
  frontendIds: Object.fromEntries((lb.frontendIPConfigurations ?? []).map((f) => [f.name!, f.id!])),
  frontendPrivateIpAddresses: Object.fromEntries(
    (lb.frontendIPConfigurations ?? []).filter((f) => f.privateIPAddress).map((f) => [f.name!, f.privateIPAddress!]),
  ),
  resourceGroup,
  location: lb.location ?? "",
  tags: userTags(lb.tags),
});

/** Members and Private Link services still referencing the load balancer release it a little after they go. */
const retryInUse = retryWhile(
  hasCode("AnotherOperationInProgress", "RetryableError", "LoadBalancerInUseByVirtualMachineScaleSet", "InUseLoadBalancerCannotBeDeleted", "CannotDeleteLoadBalancerWithPrivateLinkService"),
  { times: 18, spacing: "10 seconds" },
);

export const LoadBalancerProvider = () =>
  Provider.succeed(LoadBalancer, {
    stables: ["name", "loadBalancerId", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds);
    }),

    list: () =>
      listOwned("Microsoft.Network/loadBalancers", (r) =>
        getLb(r.resourceGroup, r.name).pipe(Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o))),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* lbName(id, olds.name));
      const observed = yield* getLb(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Network");
      const client = yield* networkClient;
      const { subscriptionId } = yield* azureEnvironment;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* lbName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const lbId = `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}/providers/Microsoft.Network/loadBalancers/${name}`;
      const desired = desiredLb(lbId, news);

      let observed = yield* getLb(resourceGroup, name);
      if (observed === undefined || view(observed) !== view(desired)) {
        const location = yield* resolveLocation(resourceGroup, news.location, observed?.location ?? output?.location);
        observed = yield* azure("loadBalancers.createOrUpdate", () =>
          client.loadBalancers.createOrUpdate(resourceGroup, name, { location, tags, ...desired }),
        ).pipe(retryInUse);
      } else if (tagsDiffer(observed.tags, tags)) {
        observed = yield* azure("loadBalancers.updateTags", () =>
          client.loadBalancers.updateTags(resourceGroup, name, { tags }),
        );
      }
      return toAttrs(resourceGroup, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* networkClient;
      yield* ignoreNotFound(
        azure("loadBalancers.delete", () => client.loadBalancers.delete(output.resourceGroup, output.name)),
      ).pipe(retryInUse);
    }),
  });
