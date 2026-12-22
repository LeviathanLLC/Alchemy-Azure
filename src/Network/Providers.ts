import * as Layer from "effect/Layer";
import { ApplicationGateway, ApplicationGatewayProvider } from "./ApplicationGateway.ts";
import { ApplicationSecurityGroup, ApplicationSecurityGroupProvider } from "./ApplicationSecurityGroup.ts";
import { AzureFirewall, AzureFirewallProvider } from "./AzureFirewall.ts";
import {
  FirewallPolicy,
  FirewallPolicyProvider,
  FirewallRuleCollectionGroup,
  FirewallRuleCollectionGroupProvider,
} from "./FirewallPolicy.ts";
import {
  LocalNetworkGateway,
  LocalNetworkGatewayProvider,
  VirtualNetworkGateway,
  VirtualNetworkGatewayConnection,
  VirtualNetworkGatewayConnectionProvider,
  VirtualNetworkGatewayProvider,
} from "./VpnGateway.ts";
import { BastionHost, BastionHostProvider } from "./BastionHost.ts";
import {
  DnsForwardingRuleset,
  DnsForwardingRulesetProvider,
  DnsResolver,
  DnsResolverInboundEndpoint,
  DnsResolverInboundEndpointProvider,
  DnsResolverOutboundEndpoint,
  DnsResolverOutboundEndpointProvider,
  DnsResolverProvider,
} from "./DnsResolver.ts";
import { DnsRecordSet, DnsRecordSetProvider, DnsZone, DnsZoneProvider } from "./DnsZone.ts";
import { FlowLog, FlowLogProvider } from "./FlowLog.ts";
import { LoadBalancer, LoadBalancerProvider } from "./LoadBalancer.ts";
import { NatGateway, NatGatewayProvider } from "./NatGateway.ts";
import { NetworkSecurityGroup, NetworkSecurityGroupProvider } from "./NetworkSecurityGroup.ts";
import { PrivateDnsRecordSet, PrivateDnsRecordSetProvider } from "./PrivateDnsRecordSet.ts";
import {
  PrivateDnsZone,
  PrivateDnsZoneLink,
  PrivateDnsZoneLinkProvider,
  PrivateDnsZoneProvider,
} from "./PrivateDnsZone.ts";
import { PrivateEndpoint, PrivateEndpointProvider } from "./PrivateEndpoint.ts";
import { PrivateLinkService, PrivateLinkServiceProvider } from "./PrivateLinkService.ts";
import { PublicIPAddress, PublicIPAddressProvider } from "./PublicIPAddress.ts";
import { RouteTable, RouteTableProvider } from "./RouteTable.ts";
import { Subnet, SubnetProvider } from "./Subnet.ts";
import { VirtualNetwork, VirtualNetworkProvider } from "./VirtualNetwork.ts";
import { VirtualNetworkPeering, VirtualNetworkPeeringProvider } from "./VirtualNetworkPeering.ts";

/** Resource classes of this service. */
export const resources = [
  VirtualNetwork,
  Subnet,
  VirtualNetworkPeering,
  NetworkSecurityGroup,
  ApplicationSecurityGroup,
  RouteTable,
  PublicIPAddress,
  NatGateway,
  LoadBalancer,
  BastionHost,
  PrivateEndpoint,
  PrivateLinkService,
  PrivateDnsZone,
  PrivateDnsZoneLink,
  PrivateDnsRecordSet,
  DnsZone,
  DnsRecordSet,
  DnsResolver,
  DnsResolverInboundEndpoint,
  DnsResolverOutboundEndpoint,
  DnsForwardingRuleset,
  FlowLog,
  FirewallPolicy,
  FirewallRuleCollectionGroup,
  AzureFirewall,
  ApplicationGateway,
  VirtualNetworkGateway,
  LocalNetworkGateway,
  VirtualNetworkGatewayConnection,
] as const;

/** Provider layers of this service. */
export const layers = () =>
  Layer.mergeAll(
    VirtualNetworkProvider(),
    SubnetProvider(),
    VirtualNetworkPeeringProvider(),
    NetworkSecurityGroupProvider(),
    ApplicationSecurityGroupProvider(),
    RouteTableProvider(),
    PublicIPAddressProvider(),
    NatGatewayProvider(),
    LoadBalancerProvider(),
    BastionHostProvider(),
    PrivateEndpointProvider(),
    PrivateLinkServiceProvider(),
    PrivateDnsZoneProvider(),
    PrivateDnsZoneLinkProvider(),
    PrivateDnsRecordSetProvider(),
    DnsZoneProvider(),
    DnsRecordSetProvider(),
    DnsResolverProvider(),
    DnsResolverInboundEndpointProvider(),
    DnsResolverOutboundEndpointProvider(),
    DnsForwardingRulesetProvider(),
    FlowLogProvider(),
    FirewallPolicyProvider(),
    FirewallRuleCollectionGroupProvider(),
    AzureFirewallProvider(),
    ApplicationGatewayProvider(),
    VirtualNetworkGatewayProvider(),
    LocalNetworkGatewayProvider(),
    VirtualNetworkGatewayConnectionProvider(),
  );
