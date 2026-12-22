/**
 * Networking lifecycle through the real Alchemy engine and the official
 * `@azure/arm-network` / `@azure/arm-privatedns` clients, against the
 * in-memory fake ARM.
 */
import * as Test from "@alchemy.run/test/Bun";
import { afterAll, expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Azure from "../../src/index.ts";
import { startFakeArm } from "../support/FakeArm.ts";

const arm = startFakeArm({
  enrich: (path, body) => {
    const lower = path.toLowerCase();
    if (/microsoft\.network\/publicipaddresses\/[^/]+$/.test(lower)) {
      body.properties.ipAddress = "20.1.2.3";
    } else if (/microsoft\.network\/privateendpoints\/[^/]+$/.test(lower)) {
      body.properties.customDnsConfigs = [{ fqdn: "x.blob.core.windows.net", ipAddresses: ["10.20.2.4"] }];
    }
    // Like real Azure: subnets always report defaultOutboundAccess, and
    // DNS drops tag keys that aren't letters, digits and underscores.
    if (/\/subnets\/[^/]+$/.test(lower)) body.properties.defaultOutboundAccess ??= false;
    if (lower.includes("/microsoft.network/privatednszones/") && body.tags) {
      body.tags = Object.fromEntries(Object.entries(body.tags).filter(([k]) => /^[A-Za-z0-9_]+$/.test(k)));
    }
  },
});
afterAll(() => arm.stop());

const { test } = Test.make({
  providers: Azure.providers().pipe(
    Layer.provide(
      Azure.fromCredential(arm.credential, {
        subscriptionId: arm.subscriptionId,
        resourceManagerEndpoint: arm.url,
      }),
    ),
  ),
});

const program = (opts: { tag: string; port: string; prefixes: string[]; registration: boolean }) =>
  Effect.gen(function* () {
    const group = yield* Azure.Resources.ResourceGroup("rg");
    const resourceGroup = group.resourceGroupName;
    const vnet = yield* Azure.Network.VirtualNetwork("vnet", {
      resourceGroup,
      addressPrefixes: opts.prefixes,
      tags: { env: opts.tag },
    });
    const nsg = yield* Azure.Network.NetworkSecurityGroup("nsg", {
      resourceGroup,
      securityRules: [
        {
          name: "allow-https",
          priority: 100,
          direction: "Inbound",
          access: "Allow",
          protocol: "Tcp",
          sourceAddressPrefixes: ["Internet"],
          destinationPortRanges: [opts.port],
        },
      ],
    });
    const ip = yield* Azure.Network.PublicIPAddress("egress-ip", { resourceGroup, zones: ["1", "2", "3"] });
    const nat = yield* Azure.Network.NatGateway("egress", {
      resourceGroup,
      publicIpAddressIds: [ip.publicIpAddressId],
    });
    const apps = yield* Azure.Network.Subnet("apps", {
      resourceGroup,
      virtualNetwork: vnet.virtualNetworkName,
      addressPrefix: "10.20.0.0/23",
      delegations: ["Microsoft.App/environments"],
      networkSecurityGroupId: nsg.networkSecurityGroupId,
      natGatewayId: nat.natGatewayId,
      defaultOutboundAccess: false,
    });
    const endpoints = yield* Azure.Network.Subnet("endpoints", {
      resourceGroup,
      virtualNetwork: vnet.virtualNetworkName,
      addressPrefix: "10.20.2.0/24",
    });
    const account = yield* Azure.Storage.StorageAccount("data", { resourceGroup });
    const zone = yield* Azure.Network.PrivateDnsZone("blob-dns", {
      resourceGroup,
      name: "privatelink.blob.core.windows.net",
    });
    const link = yield* Azure.Network.PrivateDnsZoneLink("blob-dns-link", {
      resourceGroup,
      zone: zone.name,
      virtualNetworkId: vnet.virtualNetworkId,
      registrationEnabled: opts.registration,
    });
    const pe = yield* Azure.Network.PrivateEndpoint("blob-pe", {
      resourceGroup,
      subnetId: endpoints.subnetId,
      privateLinkServiceId: account.storageAccountId,
      groupIds: ["blob"],
      privateDnsZoneIds: [zone.privateDnsZoneId],
    });
    return {
      vnetId: vnet.virtualNetworkId,
      appsSubnetId: apps.subnetId,
      nsgId: nsg.networkSecurityGroupId,
      natId: nat.natGatewayId,
      ip: ip.ipAddress,
      zoneId: zone.privateDnsZoneId,
      linkId: link.linkId,
      peId: pe.privateEndpointId,
      peIps: pe.ipAddresses,
    };
  });

const get = (id: string) => arm.resources.get(id.toLowerCase());

test.provider(
  "virtual network, subnets, NSG, NAT and private endpoint lifecycle",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      // Create.
      const v1 = { tag: "a", port: "443", prefixes: ["10.20.0.0/16"], registration: false };
      const out = yield* stack.deploy(program(v1));
      const apps = get(out.appsSubnetId);
      expect(apps.properties.addressPrefix).toBe("10.20.0.0/23");
      expect(apps.properties.delegations[0].properties.serviceName).toBe("Microsoft.App/environments");
      expect(apps.properties.networkSecurityGroup.id.toLowerCase()).toBe(out.nsgId.toLowerCase());
      expect(apps.properties.natGateway.id.toLowerCase()).toBe(out.natId.toLowerCase());
      expect(apps.properties.defaultOutboundAccess).toBe(false);
      const nsg = get(out.nsgId);
      expect(nsg.properties.securityRules[0].properties.destinationPortRange).toBe("443");
      expect(get(out.natId).sku.name).toBe("Standard");
      expect(out.ip).toBe("20.1.2.3");
      expect(get(out.zoneId).location).toBe("global");
      expect(get(out.linkId).properties.virtualNetwork.id.toLowerCase()).toBe(out.vnetId.toLowerCase());
      const pe = get(out.peId);
      expect(pe.properties.privateLinkServiceConnections[0].properties.groupIds).toEqual(["blob"]);
      const zoneGroup = get(`${out.peId}/privateDnsZoneGroups/default`);
      expect(zoneGroup.properties.privateDnsZoneConfigs[0].properties.privateDnsZoneId.toLowerCase()).toBe(
        out.zoneId.toLowerCase(),
      );
      expect(out.peIps).toEqual(["10.20.2.4"]);

      // Unchanged redeploy: no writes.
      // Forced: every reconcile re-runs against the stored state and must write nothing.
      arm.writes.length = 0;
      yield* stack.deploy(program(v1), { force: true });
      expect(arm.writes).toEqual([]);

      // Update in place: tags, an NSG rule, the address space, DNS registration.
      arm.writes.length = 0;
      const v2 = { tag: "b", port: "8443", prefixes: ["10.20.0.0/16", "10.30.0.0/16"], registration: true };
      const out2 = yield* stack.deploy(program(v2));
      expect(out2.vnetId).toBe(out.vnetId);
      expect(arm.writes.filter((w) => w.startsWith("DELETE"))).toEqual([]);
      expect(get(out.nsgId).properties.securityRules[0].properties.destinationPortRange).toBe("8443");
      expect(get(out.vnetId).properties.addressSpace.addressPrefixes).toEqual(["10.20.0.0/16", "10.30.0.0/16"]);
      expect(get(out.vnetId).tags.env).toBe("b");
      expect(get(out.linkId).properties.registrationEnabled).toBe(true);
      // Subnets were not touched by the network update.
      expect(arm.writes.some((w) => w.toLowerCase().includes("/subnets/"))).toBe(false);
      expect(get(out.appsSubnetId)).toBeDefined();

      yield* stack.destroy();
      expect([...arm.resources.keys()].filter((k) => k.includes("/providers/microsoft.network/"))).toEqual([]);
    }),
  { timeout: 120_000 },
);
