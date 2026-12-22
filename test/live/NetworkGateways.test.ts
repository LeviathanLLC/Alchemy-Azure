/**
 * Live: a Basic Azure Firewall with its policy and a rule collection group,
 * a Standard_v2 Application Gateway (autoscale 0-2) routing to example.com,
 * and a VpnGw1AZ VPN gateway with a local network gateway and an IPsec
 * connection (it stays disconnected: the on-premises address is from the
 * documentation range). All in one stack so the hourly-billed gateways run
 * once, together. A run takes about an hour (VPN gateways take 30-45
 * minutes to create and to delete) and costs around a dollar.
 *
 *   AZURE_TOKEN_CREDENTIALS=AzureCliCredential ALCHEMY_AZURE_LIVE=1 ALCHEMY_AZURE_LIVE_GATEWAYS=1 \
 *   AZURE_SUBSCRIPTION_ID=... AZURE_LOCATION=eastus2 \
 *   bun test test/live/NetworkGateways.test.ts --timeout 9000000
 */
import { expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { randomBytes } from "node:crypto";
import * as Azure from "../../src/index.ts";
import { enabled, lifecycle, test } from "../support/Live.ts";

// Generated once: a new key on each deploy would (correctly) rewrite the connection's key.
const psk = randomBytes(24).toString("base64url");

// Hourly-billed and ~45 minutes end to end (a few dollars a run): opt in explicitly.
const gatewaysEnabled = enabled && process.env.ALCHEMY_AZURE_LIVE_GATEWAYS === "1";

test.provider.skipIf(!gatewaysEnabled)(
  "gateways: basic firewall with policy, application gateway v2, site-to-site vpn",
  (stack) =>
    lifecycle(
      stack,
      Effect.gen(function* () {
        const group = yield* Azure.Resources.ResourceGroup("rg");
        const resourceGroup = group.resourceGroupName;
        const vnet = yield* Azure.Network.VirtualNetwork("hub", { resourceGroup, addressPrefixes: ["10.60.0.0/16"] });
        const subnet = (id: string, name: string, addressPrefix: string) =>
          Azure.Network.Subnet(id, { resourceGroup, virtualNetwork: vnet.virtualNetworkName, name, addressPrefix });
        // The firewall gets its own VNet: created while the app gateway and VPN
        // gateway were provisioning in the same VNet, it ended InternalServerError.
        const fwVnet = yield* Azure.Network.VirtualNetwork("fw-vnet", { resourceGroup, addressPrefixes: ["10.61.0.0/16"] });
        const fwSubnet = yield* Azure.Network.Subnet("fw-subnet", {
          resourceGroup, virtualNetwork: fwVnet.virtualNetworkName, name: "AzureFirewallSubnet", addressPrefix: "10.61.0.0/26" });
        const fwMgmtSubnet = yield* Azure.Network.Subnet("fw-mgmt-subnet", {
          resourceGroup, virtualNetwork: fwVnet.virtualNetworkName, name: "AzureFirewallManagementSubnet", addressPrefix: "10.61.0.64/26" });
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
                  targetFqdns: ["github.com", "*.github.com"],
                },
              ],
            },
            {
              kind: "Filter",
              name: "allow-dns",
              priority: 110,
              action: "Allow",
              rules: [
                {
                  ruleType: "NetworkRule",
                  name: "dns",
                  ipProtocols: ["UDP"],
                  sourceAddresses: ["10.60.0.0/16"],
                  destinationAddresses: ["168.63.129.16"],
                  destinationPorts: ["53"],
                },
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
          backendPools: [{ name: "web", fqdns: ["example.com"] }],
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
          addressPrefixes: ["10.250.0.0/16"],
        });
        const connection = yield* Azure.Network.VirtualNetworkGatewayConnection("office-link", {
          resourceGroup,
          virtualNetworkGatewayId: gateway.virtualNetworkGatewayId,
          localNetworkGatewayId: office.localNetworkGatewayId,
          sharedKey: Redacted.make(psk),
        });

        return {
          resourceGroup,
          firewallIp: firewall.privateIpAddress,
          poolId: agw.backendPoolIds.web,
          asn: gateway.asn,
          connectionId: connection.connectionId,
        };
      }),
      (out) => {
        expect(out.firewallIp).toMatch(/^10\.61\.0\.\d+$/);
        expect(out.poolId).toMatch(/\/backendAddressPools\/web$/);
        expect(out.asn).toBe(65515);
        expect(out.connectionId).toMatch(/\/connections\//);
      },
    ),
);
