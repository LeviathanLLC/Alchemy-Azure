import type { ApplicationGateway as SdkApplicationGateway } from "@azure/arm-network";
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
import { azureEnvironment } from "../Environment.ts";
import { armDiff } from "../internal/Diff.ts";
import { listOwned } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { networkClient } from "./Client.ts";
import { byName, lower, ref, retryBusy, retryInUse, sorted } from "./internal/Gateways.ts";

export interface ApplicationGatewayFrontendProps {
  /** Unique name of the frontend. */
  name: string;
  /** ARM ID of a Standard public IP: a public frontend. */
  publicIpAddressId?: string;
  /** Private frontend: a static IP in the gateway's subnet. */
  privateIpAddress?: string;
}

export interface ApplicationGatewayBackendPoolProps {
  /** Unique name of the pool. */
  name: string;
  /** Members by host name. */
  fqdns?: string[];
  /** Members by IP address. */
  ipAddresses?: string[];
}

export interface ApplicationGatewayBackendSettingsProps {
  /** Unique name of the settings. */
  name: string;
  /** Backend port. */
  port: number;
  /** @default "Http" */
  protocol?: "Http" | "Https";
  /** @default "Disabled" */
  cookieBasedAffinity?: "Enabled" | "Disabled";
  /** Seconds. @default 30 */
  requestTimeout?: number;
  /** Host header sent to the backend. */
  hostName?: string;
  /** Send the member's own host name (needed for App Service and other multi-tenant backends). @default false */
  pickHostNameFromBackendAddress?: boolean;
  /** Name of the health probe. */
  probe?: string;
  /** Prefix for the backend path. */
  path?: string;
}

export interface ApplicationGatewayListenerProps {
  /** Unique name of the listener. */
  name: string;
  /** Name of the frontend. */
  frontend: string;
  /** Frontend port number: the gateway creates the frontend port for it. */
  port: number;
  /** @default "Http" */
  protocol?: "Http" | "Https";
  /** Host names for multi-site listeners. */
  hostNames?: string[];
  /** Name of an SSL certificate (Https). */
  sslCertificate?: string;
}

export interface ApplicationGatewayRuleProps {
  /** Unique name of the rule. */
  name: string;
  /** 1-20000, lower first. */
  priority: number;
  /** Name of the listener. */
  listener: string;
  /** Name of the backend pool. */
  backendPool: string;
  /** Name of the backend settings. */
  backendSettings: string;
}

export interface ApplicationGatewayProbeProps {
  /** Unique name of the probe. */
  name: string;
  /** @default "Http" */
  protocol?: "Http" | "Https";
  /** Path, e.g. `"/healthz"`. @default "/" */
  path?: string;
  /** Host header; omit to use the backend settings' host name. */
  host?: string;
  /** Seconds. @default 30 */
  interval?: number;
  /** Seconds. @default 30 */
  timeout?: number;
  /** @default 3 */
  unhealthyThreshold?: number;
  /** Port; omit to use the backend settings' port. */
  port?: number;
  /** Healthy status codes. @default ["200-399"] */
  statusCodes?: string[];
}

export interface ApplicationGatewaySslCertificateProps {
  /** Unique name of the certificate. */
  name: string;
  /**
   * Versionless Key Vault secret URI of the certificate (`cert.secretUri`).
   * The gateway reads it with its user-assigned identity, which needs
   * `Key Vault Secrets User` on the vault.
   */
  keyVaultSecretId: string;
}

export interface ApplicationGatewayProps {
  /** Resource group to create the gateway in. Changing it replaces the gateway. */
  resourceGroup: string;
  /** Name of the gateway. Generated when omitted. Changing it replaces the gateway. */
  name?: string;
  /**
   * Location of the gateway. Changing it replaces the gateway.
   * @default the resource group's location
   */
  location?: string;
  /** SKU. `WAF_v2` needs `firewallPolicyId`. @default "Standard_v2" */
  sku?: "Standard_v2" | "WAF_v2";
  /** Fixed instance count. Ignored with `autoscale`. @default 1 */
  capacity?: number;
  /** Autoscaling instance range: min 0-125, max 2-125; min 0 keeps only the fixed cost when idle. */
  autoscale?: { minCapacity: number; maxCapacity?: number };
  /** ARM ID of the gateway's dedicated subnet. Changing it replaces the gateway. */
  subnetId: string;
  /** Frontend IP configurations: one public, optionally one private. */
  frontends: ApplicationGatewayFrontendProps[];
  /** Backend pools. */
  backendPools: ApplicationGatewayBackendPoolProps[];
  /** Backend HTTP settings. */
  backendSettings: ApplicationGatewayBackendSettingsProps[];
  /** Listeners. */
  listeners: ApplicationGatewayListenerProps[];
  /** Basic request routing rules. */
  rules: ApplicationGatewayRuleProps[];
  /** Custom health probes. */
  probes?: ApplicationGatewayProbeProps[];
  /** TLS certificates from Key Vault (need `userAssignedIdentityIds`). */
  sslCertificates?: ApplicationGatewaySslCertificateProps[];
  /** User-assigned identities, e.g. to read Key Vault certificates. */
  userAssignedIdentityIds?: string[];
  /** ARM ID of a WAF policy (`Microsoft.Network/ApplicationGatewayWebApplicationFirewallPolicies`). */
  firewallPolicyId?: string;
  /** @default true */
  enableHttp2?: boolean;
  /** Availability zones. Changing them replaces the gateway. */
  zones?: string[];
  /** User tags. */
  tags?: Record<string, string>;
}

export interface ApplicationGatewayAttributes {
  /** Name of the gateway. */
  name: string;
  /** ARM ID of the gateway. */
  applicationGatewayId: string;
  /** Backend pool ARM IDs by pool name. */
  backendPoolIds: Record<string, string>;
  /** Private IPs of private frontends, by frontend name. */
  frontendPrivateIpAddresses: Record<string, string>;
  /** Resource group of the gateway. */
  resourceGroup: string;
  /** Location of the gateway. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface ApplicationGateway extends Resource<
  "Azure.Network.ApplicationGateway",
  ApplicationGatewayProps,
  ApplicationGatewayAttributes,
  never,
  Providers
> {}

/**
 * An Application Gateway v2 (`Microsoft.Network/applicationGateways`): a
 * regional layer-7 load balancer with optional WAF. Frontends, pools,
 * settings, listeners, rules and probes are part of the resource and refer
 * to each other by name; frontend ports are derived from the listeners.
 * Needs a dedicated subnet. Bills by the hour; creating or updating one
 * takes several minutes.
 *
 * ### Routing to a Web Backend
 * **Example:** HTTP on port 80 to an external host
 * ```typescript
 * const ip = yield* Azure.Network.PublicIPAddress("agw", { resourceGroup });
 * yield* Azure.Network.ApplicationGateway("edge", {
 *   resourceGroup,
 *   subnetId: agwSubnet.subnetId,
 *   autoscale: { minCapacity: 0, maxCapacity: 2 },
 *   frontends: [{ name: "public", publicIpAddressId: ip.publicIpAddressId }],
 *   backendPools: [{ name: "web", fqdns: ["app.contoso.com"] }],
 *   backendSettings: [{ name: "https", port: 443, protocol: "Https", pickHostNameFromBackendAddress: true }],
 *   listeners: [{ name: "http", frontend: "public", port: 80 }],
 *   rules: [{ name: "web", priority: 100, listener: "http", backendPool: "web", backendSettings: "https" }],
 * });
 * ```
 *
 * @resource
 */
export const ApplicationGateway = Resource<ApplicationGateway>("Azure.Network.ApplicationGateway");

const gatewayName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 80 });

const getGateway = (resourceGroup: string, name: string) =>
  Effect.flatMap(networkClient, (client) =>
    orUndefinedIfNotFound(
      azure("applicationGateways.get", () => client.applicationGateways.get(resourceGroup, name)),
    ),
  );

const portName = (port: number) => `port-${port}`;

/** The gateway's managed configuration, normalized; sub-resources referenced by name. */
const view = (g: SdkApplicationGateway) =>
  JSON.stringify({
    sku: g.sku?.name ?? "",
    capacity: g.autoscaleConfiguration ? null : (g.sku?.capacity ?? 1),
    autoscale: g.autoscaleConfiguration
      ? { min: g.autoscaleConfiguration.minCapacity, max: g.autoscaleConfiguration.maxCapacity ?? null }
      : null,
    subnet: lower(g.gatewayIPConfigurations?.[0]?.subnet?.id),
    frontends: byName(
      (g.frontendIPConfigurations ?? []).map((f) => ({
        name: lower(f.name),
        publicIp: lower(f.publicIPAddress?.id),
        privateIp: f.privateIPAllocationMethod === "Static" ? (f.privateIPAddress ?? "") : "",
      })),
    ),
    ports: byName((g.frontendPorts ?? []).map((p) => ({ name: lower(p.name), port: p.port ?? 0 }))),
    pools: byName(
      (g.backendAddressPools ?? []).map((p) => ({
        name: lower(p.name),
        fqdns: sorted((p.backendAddresses ?? []).filter((a) => a.fqdn).map((a) => a.fqdn!)),
        ips: sorted((p.backendAddresses ?? []).filter((a) => a.ipAddress).map((a) => a.ipAddress!)),
      })),
    ),
    settings: byName(
      (g.backendHttpSettingsCollection ?? []).map((s) => ({
        name: lower(s.name),
        port: s.port ?? 0,
        protocol: s.protocol ?? "Http",
        affinity: s.cookieBasedAffinity ?? "Disabled",
        timeout: s.requestTimeout ?? 30,
        hostName: s.hostName ?? "",
        pickHost: s.pickHostNameFromBackendAddress ?? false,
        probe: ref(s.probe),
        path: s.path ?? "",
      })),
    ),
    listeners: byName(
      (g.httpListeners ?? []).map((l) => ({
        name: lower(l.name),
        frontend: ref(l.frontendIPConfiguration),
        port: ref(l.frontendPort),
        protocol: l.protocol ?? "Http",
        hostNames: sorted([...(l.hostNames ?? []), ...(l.hostName ? [l.hostName] : [])]),
        cert: ref(l.sslCertificate),
      })),
    ),
    rules: byName(
      (g.requestRoutingRules ?? []).map((r) => ({
        name: lower(r.name),
        priority: r.priority ?? 0,
        listener: ref(r.httpListener),
        pool: ref(r.backendAddressPool),
        settings: ref(r.backendHttpSettings),
      })),
    ),
    probes: byName(
      (g.probes ?? []).map((p) => ({
        name: lower(p.name),
        protocol: p.protocol ?? "Http",
        path: p.path ?? "/",
        host: p.host ?? "",
        pickHost: p.pickHostNameFromBackendHttpSettings ?? false,
        interval: p.interval ?? 30,
        timeout: p.timeout ?? 30,
        threshold: p.unhealthyThreshold ?? 3,
        port: p.port ?? null,
        codes: sorted(p.match?.statusCodes ?? ["200-399"]),
      })),
    ),
    certs: byName((g.sslCertificates ?? []).map((c) => ({ name: lower(c.name), secret: lower(c.keyVaultSecretId) }))),
    identities: sorted(Object.keys(g.identity?.userAssignedIdentities ?? {})),
    waf: lower(g.firewallPolicy?.id),
    http2: g.enableHttp2 ?? false,
    zones: sorted(g.zones),
  });

/** The desired gateway body, with sub-resource references expanded to ARM IDs. */
const desiredGateway = (gatewayId: string, news: ApplicationGatewayProps): SdkApplicationGateway => {
  const sub = (kind: string, name: string) => ({ id: `${gatewayId}/${kind}/${name}` });
  const sku = news.sku ?? "Standard_v2";
  const ports = [...new Set(news.listeners.map((l) => l.port))];
  return {
    sku: { name: sku, tier: sku, ...(news.autoscale ? {} : { capacity: news.capacity ?? 1 }) },
    ...(news.autoscale ? { autoscaleConfiguration: news.autoscale } : {}),
    gatewayIPConfigurations: [{ name: "gateway", subnet: { id: news.subnetId } }],
    frontendIPConfigurations: news.frontends.map((f) => ({
      name: f.name,
      ...(f.publicIpAddressId
        ? { publicIPAddress: { id: f.publicIpAddressId } }
        : { subnet: { id: news.subnetId }, privateIPAddress: f.privateIpAddress, privateIPAllocationMethod: "Static" }),
    })),
    frontendPorts: ports.map((port) => ({ name: portName(port), port })),
    backendAddressPools: news.backendPools.map((p) => ({
      name: p.name,
      backendAddresses: [
        ...(p.fqdns ?? []).map((fqdn) => ({ fqdn })),
        ...(p.ipAddresses ?? []).map((ipAddress) => ({ ipAddress })),
      ],
    })),
    backendHttpSettingsCollection: news.backendSettings.map((s) => ({
      name: s.name,
      port: s.port,
      protocol: s.protocol ?? "Http",
      cookieBasedAffinity: s.cookieBasedAffinity ?? "Disabled",
      requestTimeout: s.requestTimeout ?? 30,
      hostName: s.hostName,
      pickHostNameFromBackendAddress: s.pickHostNameFromBackendAddress ?? false,
      probe: s.probe ? sub("probes", s.probe) : undefined,
      path: s.path,
    })),
    httpListeners: news.listeners.map((l) => ({
      name: l.name,
      frontendIPConfiguration: sub("frontendIPConfigurations", l.frontend),
      frontendPort: sub("frontendPorts", portName(l.port)),
      protocol: l.protocol ?? "Http",
      ...(l.hostNames?.length ? { hostNames: l.hostNames } : {}),
      sslCertificate: l.sslCertificate ? sub("sslCertificates", l.sslCertificate) : undefined,
    })),
    requestRoutingRules: news.rules.map((r) => ({
      name: r.name,
      ruleType: "Basic",
      priority: r.priority,
      httpListener: sub("httpListeners", r.listener),
      backendAddressPool: sub("backendAddressPools", r.backendPool),
      backendHttpSettings: sub("backendHttpSettingsCollection", r.backendSettings),
    })),
    probes: (news.probes ?? []).map((p) => ({
      name: p.name,
      protocol: p.protocol ?? "Http",
      path: p.path ?? "/",
      host: p.host,
      pickHostNameFromBackendHttpSettings: p.host === undefined,
      interval: p.interval ?? 30,
      timeout: p.timeout ?? 30,
      unhealthyThreshold: p.unhealthyThreshold ?? 3,
      port: p.port,
      match: { statusCodes: p.statusCodes ?? ["200-399"] },
    })),
    sslCertificates: (news.sslCertificates ?? []).map((c) => ({ name: c.name, keyVaultSecretId: c.keyVaultSecretId })),
    ...(news.userAssignedIdentityIds?.length
      ? {
          identity: {
            type: "UserAssigned",
            userAssignedIdentities: Object.fromEntries(news.userAssignedIdentityIds.map((i) => [i, {}])),
          },
        }
      : {}),
    ...(news.firewallPolicyId ? { firewallPolicy: { id: news.firewallPolicyId } } : {}),
    enableHttp2: news.enableHttp2 ?? true,
    ...(news.zones?.length ? { zones: news.zones } : {}),
  };
};

const toAttrs = (resourceGroup: string, name: string, g: SdkApplicationGateway): ApplicationGatewayAttributes => ({
  name,
  applicationGatewayId: g.id!,
  backendPoolIds: Object.fromEntries((g.backendAddressPools ?? []).map((p) => [p.name!, p.id!])),
  frontendPrivateIpAddresses: Object.fromEntries(
    (g.frontendIPConfigurations ?? []).filter((f) => f.privateIPAddress).map((f) => [f.name!, f.privateIPAddress!]),
  ),
  resourceGroup,
  location: g.location ?? "",
  tags: userTags(g.tags),
});

export const ApplicationGatewayProvider = () =>
  Provider.succeed(ApplicationGateway, {
    stables: ["name", "applicationGatewayId", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, ["subnetId", "zones"]);
    }),

    list: () =>
      listOwned("Microsoft.Network/applicationGateways", (r) =>
        getGateway(r.resourceGroup, r.name).pipe(Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o))),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* gatewayName(id, olds.name));
      const observed = yield* getGateway(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Network");
      const client = yield* networkClient;
      const { subscriptionId } = yield* azureEnvironment;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* gatewayName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const gatewayId = `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}/providers/Microsoft.Network/applicationGateways/${name}`;
      const desired = desiredGateway(gatewayId, news);

      let observed = yield* getGateway(resourceGroup, name);
      if (observed === undefined || view(observed) !== view(desired)) {
        const location = yield* resolveLocation(resourceGroup, news.location, observed?.location ?? output?.location);
        observed = yield* azure("applicationGateways.createOrUpdate", () =>
          client.applicationGateways.createOrUpdate(resourceGroup, name, { location, tags, ...desired }),
        ).pipe(retryBusy);
      } else if (tagsDiffer(observed.tags, tags)) {
        observed = yield* azure("applicationGateways.updateTags", () =>
          client.applicationGateways.updateTags(resourceGroup, name, { tags }),
        ).pipe(retryBusy);
      }
      return toAttrs(resourceGroup, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* networkClient;
      yield* ignoreNotFound(
        azure("applicationGateways.delete", () => client.applicationGateways.delete(output.resourceGroup, output.name)),
      ).pipe(retryInUse());
    }),
  });
