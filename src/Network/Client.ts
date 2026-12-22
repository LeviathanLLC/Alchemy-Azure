import { DnsResolverManagementClient } from "@azure/arm-dnsresolver";
import { DnsManagementClient } from "@azure/arm-dns";
import { NetworkManagementClient } from "@azure/arm-network";
import { PrivateDnsManagementClient } from "@azure/arm-privatedns";
import { client } from "../Clients.ts";

export const networkClient = client(
  "network",
  (credential, subscriptionId, options) => new NetworkManagementClient(credential, subscriptionId, options),
);

export const privateDnsClient = client(
  "privatedns",
  (credential, subscriptionId, options) => new PrivateDnsManagementClient(credential, subscriptionId, options),
);

export const dnsClient = client(
  "dns",
  (credential, subscriptionId, options) => new DnsManagementClient(credential, subscriptionId, options),
);

export const dnsResolverClient = client(
  "dnsresolver",
  (credential, subscriptionId, options) => new DnsResolverManagementClient(credential, subscriptionId, options),
);
