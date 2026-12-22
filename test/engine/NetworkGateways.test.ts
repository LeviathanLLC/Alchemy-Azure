/**
 * Azure Firewall (policy, rule collection groups), Application Gateway v2
 * and a site-to-site VPN (gateway, local gateway, connection), through the
 * real Alchemy engine against the in-memory fake ARM.
 */
import * as Test from "@alchemy.run/test/Bun";
import { afterAll, expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Azure from "../../src/index.ts";
import { startFakeArm } from "../support/FakeArm.ts";

const sharedKeys = new Map<string, string>();

const arm = startFakeArm({
  enrich: (path, body) => {
    const lower = path.toLowerCase();
    const props = body.properties;
    const withIds = (items: any[] | undefined, kind: string) => {
      for (const item of items ?? []) item.id = `${path}/${kind}/${item.name}`;
    };
    if (/microsoft\.network\/applicationgateways\/[^/]+$/.test(lower)) {
      for (const kind of [
        "gatewayIPConfigurations",
        "frontendIPConfigurations",
        "frontendPorts",
        "backendAddressPools",
        "backendHttpSettingsCollection",
        "httpListeners",
        "requestRoutingRules",
        "probes",
        "sslCertificates",
      ]) {
        withIds(props[kind], kind);
      }
      // Azure fills in defaults the program didn't set.
      for (const p of props.probes ?? []) p.properties.minServers ??= 0;
      for (const l of props.httpListeners ?? []) l.properties.requireServerNameIndication ??= false;
    } else if (/microsoft\.network\/azurefirewalls\/[^/]+$/.test(lower)) {
      withIds(props.ipConfigurations, "azureFirewallIpConfigurations");
      const first = (props.ipConfigurations ?? []).find((c: any) => c.properties?.subnet);
      if (first) first.properties.privateIPAddress ??= "10.60.0.4";
    } else if (/microsoft\.network\/virtualnetworkgateways\/[^/]+$/.test(lower)) {
      props.bgpSettings ??= { asn: 65515, bgpPeeringAddress: "10.60.3.254", peerWeight: 0 };
      props.vpnGatewayGeneration ??= "Generation1";
    } else if (/microsoft\.network\/connections\/[^/]+$/.test(lower)) {
      // The key is write-only: keep it aside, as ARM does.
      if (props.sharedKey !== undefined) sharedKeys.set(lower, props.sharedKey);
      delete props.sharedKey;
      props.connectionStatus = "NotConnected";
      // Azure returns the gateway references as bare IDs (no `properties`).
      for (const key of ["virtualNetworkGateway1", "virtualNetworkGateway2", "localNetworkGateway2"]) {
        if (props[key]) props[key] = { id: props[key].id };
      }
    }
  },
  handle: ({ method, path, body }, resources) => {
    const lower = path.toLowerCase();
    if (!lower.endsWith("/sharedkey")) return undefined;
    const connection = lower.replace(/\/sharedkey$/, "");
    if (!resources.has(connection)) return Response.json({ error: { code: "NotFound", message: "no connection" } }, { status: 404 });
    if (method === "PUT") sharedKeys.set(connection, body.value);
    return Response.json({ value: sharedKeys.get(connection) ?? "" });
  },
});
afterAll(() => arm.stop());

const { test } = Test.make({
  providers: Azure.providers().pipe(
    Layer.provide(
      Azure.fromCredential(arm.credential, {
        subscriptionId: arm.subscriptionId,
        resourceManagerEndpoint: arm.url,
        location: "eastus",
      }),
    ),
  ),
});

const program = (o: { extraRule: boolean; poolMembers: string[]; onPrem: string[]; psk: string }) =>
  Effect.gen(function* () {
    const group = yield* Azure.Resources.ResourceGroup("rg");
    const resourceGroup = group.resourceGroupName;
    const vnet = yield* Azure.Network.VirtualNetwork("hub", { resourceGroup, addressPrefixes: ["10.60.0.0/16"] });
    const subnet = (id: string, name: string, addressPrefix: string) =>
      Azure.Network.Subnet(id, { resourceGroup, virtualNetwork: vnet.virtualNetworkName, name, addressPrefix });
    const fwSubnet = yield* subnet("fw-subnet", "AzureFirewallSubnet", "10.60.0.0/26");
    const fwMgmtSubnet = yield* subnet("fw-mgmt-subnet", "AzureFirewallManagementSubnet", "10.60.0.64/26");
    const agwSubnet = yield* subnet("agw-subnet", "appgw", "10.60.1.0/24");
    const gwSubnet = yield* subnet("gw-subnet", "GatewaySubnet", "10.60.3.0/27");

    const ip = (id: string, zones?: string[]) => Azure.Network.PublicIPAddress(id, { resourceGroup, zones });
    const fwIp = yield* ip("fw-ip");
    const fwMgmtIp = yield* ip("fw-mgmt-ip");
    const agwIp = yield* ip("agw-ip");
    const vpnIp = yield* ip("vpn-ip", ["1", "2", "3"]);

    const policy = yield* Azure.Network.FirewallPolicy("policy", { resourceGroup, tier: "Basic" });
    const rules = yield* Azure.Network.FirewallRuleCollectionGroup("rules", {
      resourceGroup,
      firewallPolicy: policy.name,
      priority: 200,
      ruleCollections: [
        {
          kind: "Filter",
          name: "allow-web",
          priority: 100,
          action: "Allow",
          rules: [
            {
              ruleType: "ApplicationRule",
              name: "github",
              protocols: [{ protocolType: "Https", port: 443 }],
              sourceAddresses: ["10.60.0.0/16"],
              targetFqdns: ["github.com"],
            },
            ...(o.extraRule
              ? [
                  {
                    ruleType: "NetworkRule" as const,
                    name: "dns",
                    ipProtocols: ["UDP" as const],
                    sourceAddresses: ["10.60.0.0/16"],
                    destinationAddresses: ["168.63.129.16"],
                    destinationPorts: ["53"],
                  },
                ]
              : []),
          ],
        },
      ],
    });
    const firewall = yield* Azure.Network.AzureFirewall("fw", {
      resourceGroup,
      tier: "Basic",
      firewallPolicyId: rules.firewallPolicyId,
      subnetId: fwSubnet.subnetId,
      publicIpAddressIds: [fwIp.publicIpAddressId],
      managementSubnetId: fwMgmtSubnet.subnetId,
      managementPublicIpAddressId: fwMgmtIp.publicIpAddressId,
    });

    const agw = yield* Azure.Network.ApplicationGateway("agw", {
      resourceGroup,
      subnetId: agwSubnet.subnetId,
      autoscale: { minCapacity: 0, maxCapacity: 2 },
      frontends: [{ name: "public", publicIpAddressId: agwIp.publicIpAddressId }],
      backendPools: [{ name: "web", fqdns: o.poolMembers }],
      backendSettings: [{ name: "http", port: 80, pickHostNameFromBackendAddress: true, probe: "health" }],
      listeners: [{ name: "http", frontend: "public", port: 80 }],
      rules: [{ name: "web", priority: 100, listener: "http", backendPool: "web", backendSettings: "http" }],
      probes: [{ name: "health", path: "/" }],
    });

    const gateway = yield* Azure.Network.VirtualNetworkGateway("vpn", {
      resourceGroup,
      subnetId: gwSubnet.subnetId,
      publicIpAddressId: vpnIp.publicIpAddressId,
    });
    const office = yield* Azure.Network.LocalNetworkGateway("office", {
      resourceGroup,
      gatewayIpAddress: "203.0.113.10",
      addressPrefixes: o.onPrem,
    });
    const connection = yield* Azure.Network.VirtualNetworkGatewayConnection("office-link", {
      resourceGroup,
      virtualNetworkGatewayId: gateway.virtualNetworkGatewayId,
      localNetworkGatewayId: office.localNetworkGatewayId,
      sharedKey: Redacted.make(o.psk),
    });

    return {
      firewallIp: firewall.privateIpAddress,
      poolId: agw.backendPoolIds.web,
      gatewayAsn: gateway.asn,
      connectionStatus: connection.connectionStatus,
    };
  });

test.provider(
  "firewall, application gateway and vpn",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const v1 = { extraRule: false, poolMembers: ["example.com"], onPrem: ["10.250.0.0/16"], psk: "psk-one" };
      const out = yield* stack.deploy(program(v1));
      expect(out.firewallIp).toBe("10.60.0.4");
      expect(out.poolId).toMatch(/\/applicationGateways\/[^/]+\/backendAddressPools\/web$/);
      expect(out.gatewayAsn).toBe(65515);
      expect(out.connectionStatus).toBe("NotConnected");

      const find = (fragment: string) => [...arm.resources.entries()].find(([k]) => k.includes(fragment))?.[1];
      const agw = find("/applicationgateways/");
      expect(agw.properties.frontendPorts.map((p: any) => p.properties.port)).toEqual([80]);
      expect(agw.properties.requestRoutingRules[0].properties.httpListener.id).toMatch(/\/httpListeners\/http$/);
      const fw = find("/azurefirewalls/");
      expect(fw.properties.sku).toEqual({ name: "AZFW_VNet", tier: "Basic" });
      expect(fw.properties.managementIpConfiguration.properties.subnet.id).toMatch(/AzureFirewallManagementSubnet$/);
      const connection = find("/connections/");
      expect(connection.properties.sharedKey).toBeUndefined();

      let mark = arm.writes.length;
      yield* stack.deploy(program(v1), { force: true });
      expect(arm.writes.slice(mark)).toEqual([]);

      // New rule, pool member, on-premises range and pre-shared key: all in place.
      mark = arm.writes.length;
      const v2 = { extraRule: true, poolMembers: ["example.com", "example.org"], onPrem: ["10.250.0.0/16", "10.251.0.0/16"], psk: "psk-two" };
      yield* stack.deploy(program(v2));
      const writes = arm.writes.slice(mark);
      expect(writes.filter((w) => w.startsWith("DELETE"))).toEqual([]);
      expect(writes.some((w) => /ruleCollectionGroups\//i.test(w))).toBe(true);
      expect(writes.some((w) => /applicationGateways\//i.test(w))).toBe(true);
      expect(writes.some((w) => /localNetworkGateways\//i.test(w))).toBe(true);
      expect(writes.some((w) => /\/sharedkey$/i.test(w))).toBe(true);
      expect(writes.some((w) => /azureFirewalls\//i.test(w))).toBe(false);
      expect(writes.some((w) => /virtualNetworkGateways\//i.test(w))).toBe(false);

      mark = arm.writes.length;
      yield* stack.deploy(program(v2), { force: true });
      expect(arm.writes.slice(mark)).toEqual([]);

      yield* stack.destroy();
      expect([...arm.resources.keys()]).toEqual([]);
    }),
  { timeout: 120_000 },
);
