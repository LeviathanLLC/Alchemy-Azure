/**
 * The networking additions: route tables, peering, application security
 * groups, a load balancer with a VM in its pool, Bastion, a Private Link
 * service, public and private DNS records, DNS Private Resolver, VNet flow
 * logs and Front Door, through the real Alchemy engine against the fake ARM.
 */
import * as Test from "@alchemy.run/test/Bun";
import * as Output from "alchemy/Output";
import { afterAll, expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Azure from "../../src/index.ts";
import { startFakeArm } from "../support/FakeArm.ts";

const arm = startFakeArm({
  enrich: (path, body) => {
    const lower = path.toLowerCase();
    const props = body.properties;
    const withIds = (items: any[] | undefined, kind: string) => {
      for (const item of items ?? []) item.id = `${path}/${kind}/${item.name}`;
    };
    if (/microsoft\.network\/loadbalancers\/[^/]+$/.test(lower)) {
      withIds(props.frontendIPConfigurations, "frontendIPConfigurations");
      withIds(props.backendAddressPools, "backendAddressPools");
      withIds(props.probes, "probes");
      withIds(props.loadBalancingRules, "loadBalancingRules");
      for (const f of props.frontendIPConfigurations ?? []) {
        if (f.properties.subnet) f.properties.privateIPAddress ??= "10.0.2.10";
      }
      // Azure lists VMs that joined a pool through their NIC among the pool's addresses.
      for (const p of props.backendAddressPools ?? []) {
        p.properties ??= {};
        p.properties.loadBalancerBackendAddresses ??= [
          { name: "nic-member", properties: { networkInterfaceIPConfiguration: { id: "/nic/ipConfigurations/ipconfig1" } } },
        ];
      }
    } else if (/microsoft\.network\/networkinterfaces\/[^/]+$/.test(lower)) {
      for (const ip of props.ipConfigurations ?? []) ip.properties.privateIPAddress ??= "10.0.1.4";
    } else if (/microsoft\.compute\/virtualmachines\/[^/]+$/.test(lower)) {
      props.vmId ??= crypto.randomUUID();
      if (props.osProfile) delete props.osProfile.customData;
    } else if (/virtualnetworkpeerings\/[^/]+$/.test(lower)) {
      props.peeringState = "Connected";
    } else if (/microsoft\.network\/privatelinkservices\/[^/]+$/.test(lower)) {
      props.alias = `${body.name}.${crypto.randomUUID()}.eastus.azure.privatelinkservice`;
    } else if (/microsoft\.network\/bastionhosts\/[^/]+$/.test(lower)) {
      props.dnsName = `bst-${crypto.randomUUID()}.bastion.azure.com`;
    } else if (/microsoft\.network\/dnszones\/[^/]+$/.test(lower)) {
      props.nameServers = ["ns1-01.azure-dns.com.", "ns2-01.azure-dns.net."];
    } else if (/inboundendpoints\/[^/]+$/.test(lower)) {
      for (const c of props.ipConfigurations ?? []) c.privateIpAddress ??= "10.0.3.4";
    } else if (/microsoft\.cdn\/profiles\/[^/]+$/.test(lower)) {
      props.frontDoorId ??= crypto.randomUUID();
    } else if (/afdendpoints\/[^/]+$/.test(lower)) {
      props.hostName = `${body.name}-abc123.z01.azurefd.net`;
    } else if (/customdomains\/[^/]+$/.test(lower)) {
      props.validationProperties = { validationToken: "token-123" };
      props.domainValidationState = "Pending";
    }
  },
});
afterAll(() => arm.stop());

// The region's Network Watcher, which Azure creates with the first network.
const watcherId = `/subscriptions/${arm.subscriptionId}/resourceGroups/NetworkWatcherRG/providers/Microsoft.Network/networkWatchers/NetworkWatcher_eastus`;
arm.resources.set(watcherId.toLowerCase(), { id: watcherId, name: "NetworkWatcher_eastus", location: "eastus", properties: {} });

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

const program = (o: { nextHop: string; probePort: number; ip: string; forwarded: boolean; weight: number; dnsServer: string }) =>
  Effect.gen(function* () {
    const group = yield* Azure.Resources.ResourceGroup("rg");
    const resourceGroup = group.resourceGroupName;

    // Hub and spoke, peered both ways, the spoke routed through an appliance.
    const hub = yield* Azure.Network.VirtualNetwork("hub", { resourceGroup, addressPrefixes: ["10.0.0.0/16"] });
    const spoke = yield* Azure.Network.VirtualNetwork("spoke", { resourceGroup, addressPrefixes: ["10.1.0.0/16"] });
    yield* Azure.Network.VirtualNetworkPeering("hub-to-spoke", {
      resourceGroup,
      virtualNetwork: hub.virtualNetworkName,
      remoteVirtualNetworkId: spoke.virtualNetworkId,
    });
    const back = yield* Azure.Network.VirtualNetworkPeering("spoke-to-hub", {
      resourceGroup,
      virtualNetwork: spoke.virtualNetworkName,
      remoteVirtualNetworkId: hub.virtualNetworkId,
      allowForwardedTraffic: o.forwarded,
    });
    const routes = yield* Azure.Network.RouteTable("egress", {
      resourceGroup,
      routes: [{ name: "default", addressPrefix: "0.0.0.0/0", nextHopType: "VirtualAppliance", nextHopIpAddress: o.nextHop }],
    });
    const workloads = yield* Azure.Network.Subnet("workloads", {
      resourceGroup,
      virtualNetwork: spoke.virtualNetworkName,
      addressPrefix: "10.1.1.0/24",
      routeTableId: routes.routeTableId,
    });

    // VMs in an application security group behind an internal load balancer.
    const web = yield* Azure.Network.ApplicationSecurityGroup("web", { resourceGroup });
    yield* Azure.Network.NetworkSecurityGroup("web-nsg", {
      resourceGroup,
      securityRules: [
        {
          name: "lb-to-web",
          priority: 100,
          direction: "Inbound",
          access: "Allow",
          protocol: "Tcp",
          sourceAddressPrefixes: ["AzureLoadBalancer"],
          destinationApplicationSecurityGroupIds: [web.applicationSecurityGroupId],
          destinationPortRanges: ["80"],
        },
      ],
    });
    const lbSubnet = yield* Azure.Network.Subnet("lb", {
      resourceGroup,
      virtualNetwork: hub.virtualNetworkName,
      addressPrefix: "10.0.2.0/24",
      privateLinkServiceNetworkPolicies: "Disabled",
    });
    const lb = yield* Azure.Network.LoadBalancer("ilb", {
      resourceGroup,
      frontends: [{ name: "internal", subnetId: lbSubnet.subnetId }],
      backendPools: [{ name: "web" }],
      probes: [{ name: "http", protocol: "Http", port: o.probePort, requestPath: "/healthz" }],
      rules: [{ name: "http", frontend: "internal", backendPool: "web", probe: "http", frontendPort: 80, backendPort: 80 }],
    });
    const vm = yield* Azure.Compute.VirtualMachine("web-1", {
      resourceGroup,
      subnetId: workloads.subnetId,
      sshPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleKeyForTestsOnly test",
      loadBalancerBackendPoolIds: [lb.backendPoolIds.web],
      applicationSecurityGroupIds: [web.applicationSecurityGroupId],
    });
    const pls = yield* Azure.Network.PrivateLinkService("api-pls", {
      resourceGroup,
      loadBalancerFrontendIds: [lb.frontendIds.internal],
      subnetId: lbSubnet.subnetId,
    });
    yield* Azure.Network.BastionHost("ssh", { resourceGroup, virtualNetworkId: hub.virtualNetworkId });

    // DNS: a public zone with records, a private record, a hybrid resolver.
    const zone = yield* Azure.Network.DnsZone("zone", { resourceGroup, name: "alchemy-test.example" });
    const www = yield* Azure.Network.DnsRecordSet("www", {
      resourceGroup,
      zone: zone.name,
      name: "www",
      type: "A",
      records: [o.ip],
      ttl: 300,
    });
    yield* Azure.Network.DnsRecordSet("mail", {
      resourceGroup,
      zone: zone.name,
      name: "@",
      type: "MX",
      records: [{ preference: 10, exchange: "mail.alchemy-test.example" }],
    });
    yield* Azure.Network.DnsRecordSet("spf", {
      resourceGroup,
      zone: zone.name,
      name: "@",
      type: "TXT",
      records: ["v=spf1 -all", "x".repeat(300)],
    });
    const internal = yield* Azure.Network.PrivateDnsZone("internal", { resourceGroup, name: "internal.example" });
    const api = yield* Azure.Network.PrivateDnsRecordSet("api", {
      resourceGroup,
      zone: internal.name,
      name: "api",
      type: "A",
      records: [lb.frontendPrivateIpAddresses.internal],
    });
    const inSubnet = yield* Azure.Network.Subnet("dns-in", {
      resourceGroup,
      virtualNetwork: hub.virtualNetworkName,
      addressPrefix: "10.0.3.0/28",
      delegations: ["Microsoft.Network/dnsResolvers"],
    });
    const outSubnet = yield* Azure.Network.Subnet("dns-out", {
      resourceGroup,
      virtualNetwork: hub.virtualNetworkName,
      addressPrefix: "10.0.3.16/28",
      delegations: ["Microsoft.Network/dnsResolvers"],
    });
    const resolver = yield* Azure.Network.DnsResolver("dns", { resourceGroup, virtualNetworkId: hub.virtualNetworkId });
    const inbound = yield* Azure.Network.DnsResolverInboundEndpoint("in", {
      resourceGroup,
      dnsResolver: resolver.name,
      subnetId: inSubnet.subnetId,
    });
    const outbound = yield* Azure.Network.DnsResolverOutboundEndpoint("out", {
      resourceGroup,
      dnsResolver: resolver.name,
      subnetId: outSubnet.subnetId,
    });
    yield* Azure.Network.DnsForwardingRuleset("corp", {
      resourceGroup,
      outboundEndpointIds: [outbound.outboundEndpointId],
      rules: [{ name: "corp", domainName: "corp.example.", targets: [{ ipAddress: o.dnsServer }] }],
      virtualNetworkIds: [spoke.virtualNetworkId],
    });

    // Flow logs for the spoke.
    const logs = yield* Azure.Storage.StorageAccount("flowlogs", { resourceGroup });
    const flowLog = yield* Azure.Network.FlowLog("spoke-flows", {
      targetResourceId: spoke.virtualNetworkId,
      storageAccountId: logs.storageAccountId,
    });

    // Front Door in front of the public record's host.
    const fd = yield* Azure.FrontDoor.Profile("cdn", { resourceGroup });
    const endpoint = yield* Azure.FrontDoor.Endpoint("web-endpoint", { resourceGroup, profile: fd.name });
    const origins = yield* Azure.FrontDoor.OriginGroup("origins", {
      resourceGroup,
      profile: fd.name,
      origins: [
        { name: "primary", hostName: www.fqdn, weight: o.weight },
        { name: "backup", hostName: "backup.alchemy-test.example", priority: 2 },
      ],
      healthProbe: { path: "/healthz" },
    });
    const domain = yield* Azure.FrontDoor.CustomDomain("www-domain", {
      resourceGroup,
      profile: fd.name,
      hostName: www.fqdn,
      azureDnsZoneId: zone.dnsZoneId,
    });
    yield* Azure.Network.DnsRecordSet("www-validation", {
      resourceGroup,
      zone: zone.name,
      name: "_dnsauth.www",
      type: "TXT",
      records: [domain.validationToken],
      ttl: 300,
    });
    yield* Azure.FrontDoor.Route("all", {
      resourceGroup,
      profile: fd.name,
      endpoint: endpoint.name,
      originGroupId: origins.originGroupId,
      customDomainIds: [domain.customDomainId],
      caching: { compressContentTypes: ["text/html"] },
    });

    return {
      peering: back.peeringState,
      vmIp: vm.privateIpAddress,
      pools: lb.backendPoolIds,
      alias: pls.alias,
      nameServers: zone.nameServers,
      www: www.fqdn,
      api: api.fqdn,
      inboundIp: inbound.privateIpAddress,
      flowLog: flowLog.flowLogId,
      endpoint: endpoint.url,
      token: domain.validationToken,
      apiRecord: Output.interpolate`${api.fqdn}`,
    };
  });

const initial = { nextHop: "10.0.0.4", probePort: 80, ip: "203.0.113.10", forwarded: false, weight: 1000, dnsServer: "192.168.0.10" };

test.provider(
  "networking: routes, peering, ASG, LB, bastion, private link, DNS, resolver, flow logs, front door",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const out = yield* stack.deploy(program(initial));
      expect(out.peering).toBe("Connected");
      expect(Object.keys(out.pools)).toEqual(["web"]);
      expect(out.alias).toMatch(/privatelinkservice$/);
      expect(out.nameServers.length).toBe(2);
      expect(out.www).toBe("www.alchemy-test.example");
      expect(out.api).toBe("api.internal.example");
      expect(out.inboundIp).toBe("10.0.3.4");
      expect(out.flowLog).toMatch(/networkWatchers\/NetworkWatcher_eastus\/flowLogs\//);
      expect(out.endpoint).toMatch(/^https:\/\/.+\.azurefd\.net$/);
      expect(out.token).toBe("token-123");

      const find = (fragment: string) =>
        [...arm.resources.entries()].filter(([k]) => k.includes(fragment.toLowerCase())).map(([, v]) => v);
      // The subnet uses the route table; the NIC joined the pool and the ASG.
      expect(find("/subnets/").find((s) => s.properties.routeTable)?.properties.routeTable.id).toMatch(/routeTables\//);
      const nicIp = find("/networkinterfaces/")[0].properties.ipConfigurations[0].properties;
      expect(nicIp.loadBalancerBackendAddressPools[0].id).toMatch(/backendAddressPools\/web$/);
      expect(nicIp.applicationSecurityGroups[0].id).toMatch(/applicationSecurityGroups\//);
      // Long TXT values are split into 255-character strings.
      const spf = find("/dnszones/alchemy-test.example/txt/@")[0];
      expect(spf.properties.TXTRecords.map((r: { value: string[] }) => r.value.length).sort()).toEqual([1, 2]);
      // The record set carries Alchemy's ownership marks as DNS-safe metadata.
      expect(Object.keys(spf.properties.metadata)).toContain("alchemy__stack");
      expect(find("/forwardingrules/").length).toBe(1);
      expect(find("/dnsforwardingrulesets/").filter((r) => r.id.toLowerCase().includes("/virtualnetworklinks/")).length).toBe(1);
      expect(find("/origingroups/").filter((r) => r.id.toLowerCase().includes("/origins/")).length).toBe(2);

      // Forced redeploy of unchanged inputs: no writes.
      let mark = arm.writes.length;
      yield* stack.deploy(program(initial), { force: true });
      expect(arm.writes.slice(mark)).toEqual([]);

      // In-place updates across the board, no replacements.
      mark = arm.writes.length;
      yield* stack.deploy(
        program({ nextHop: "10.0.0.5", probePort: 8080, ip: "203.0.113.20", forwarded: true, weight: 500, dnsServer: "192.168.0.11" }),
      );
      const writes = arm.writes.slice(mark);
      expect(writes.filter((w) => w.startsWith("DELETE"))).toEqual([]);
      expect(find("/routetables/")[0].properties.routes[0].properties.nextHopIpAddress).toBe("10.0.0.5");
      expect(find("/loadbalancers/")[0].properties.probes[0].properties.port).toBe(8080);
      expect(find("/dnszones/alchemy-test.example/a/www")[0].properties.ARecords[0].ipv4Address).toBe("203.0.113.20");
      expect(find("/forwardingrules/")[0].properties.targetDnsServers[0].ipAddress).toBe("192.168.0.11");
      expect(
        find("/origins/primary")[0].properties.weight,
      ).toBe(500);
      expect(
        find("/virtualnetworkpeerings/").find((p) => p.properties.allowForwardedTraffic)?.properties.allowForwardedTraffic,
      ).toBe(true);

      yield* stack.destroy();
      expect([...arm.resources.keys()]).toEqual([watcherId.toLowerCase()]);
    }),
  { timeout: 180_000 },
);
