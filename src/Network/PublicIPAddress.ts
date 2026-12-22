import type { PublicIPAddress as SdkPublicIp } from "@azure/arm-network";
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
import type { Providers } from "../Providers.ts";
import { networkClient } from "./Client.ts";
import { listOwned } from "../internal/List.ts";

export interface PublicIPAddressProps {
  /** Resource group to create the address in. Changing it replaces the address. */
  resourceGroup: string;
  /** Name of the address. Generated when omitted. Changing it replaces the address. */
  name?: string;
  /**
   * Location of the address. Changing it replaces the address.
   * @default the resource group's location
   */
  location?: string;
  /** IP version. Changing it replaces the address. @default "IPv4" */
  version?: "IPv4" | "IPv6";
  /** Availability zones, e.g. `["1", "2", "3"]` for zone-redundant. Changing them replaces the address. */
  zones?: string[];
  /** DNS label: the address gets `<label>.<region>.cloudapp.azure.com`. */
  domainNameLabel?: string;
  /** TCP idle timeout in minutes (4-30). @default 4 */
  idleTimeoutInMinutes?: number;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface PublicIPAddressAttributes {
  /** Name of the address. */
  name: string;
  /** ARM ID of the address. */
  publicIpAddressId: string;
  /** The allocated IP address. */
  ipAddress: string | undefined;
  /** FQDN, if `domainNameLabel` is set. */
  fqdn: string | undefined;
  /** Resource group of the address. */
  resourceGroup: string;
  /** Location of the address. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface PublicIPAddress extends Resource<
  "Azure.Network.PublicIPAddress",
  PublicIPAddressProps,
  PublicIPAddressAttributes,
  never,
  Providers
> {}

/**
 * A static Standard-SKU public IP address (`Microsoft.Network/publicIPAddresses`)
 * for NAT gateways, load balancers and application gateways.
 *
 * ### Creating an Address
 * **Example:** Zone-redundant IP for a NAT gateway
 * ```typescript
 * const ip = yield* Azure.Network.PublicIPAddress("egress", {
 *   resourceGroup: group.resourceGroupName,
 *   zones: ["1", "2", "3"],
 * });
 * ```
 *
 * @resource
 */
export const PublicIPAddress = Resource<PublicIPAddress>("Azure.Network.PublicIPAddress");

const ipName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 80 });

const getIp = (resourceGroup: string, name: string) =>
  Effect.flatMap(networkClient, (client) =>
    orUndefinedIfNotFound(azure("publicIPAddresses.get", () => client.publicIPAddresses.get(resourceGroup, name))),
  );

const toAttrs = (resourceGroup: string, name: string, ip: SdkPublicIp): PublicIPAddressAttributes => ({
  name,
  publicIpAddressId: ip.id!,
  ipAddress: ip.ipAddress,
  fqdn: ip.dnsSettings?.fqdn,
  resourceGroup,
  location: ip.location ?? "",
  tags: userTags(ip.tags),
});

export const PublicIPAddressProvider = () =>
  Provider.succeed(PublicIPAddress, {
    stables: ["name", "publicIpAddressId", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, ["version", "zones"]);
    }),

    list: () =>
      listOwned(
        "Microsoft.Network/publicIPAddresses",
        (r) =>
          getIp(r.resourceGroup, r.name).pipe(
            Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o)),
          )
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* ipName(id, olds.name));
      const observed = yield* getIp(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Network");
      const client = yield* networkClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* ipName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const idleTimeoutInMinutes = news.idleTimeoutInMinutes ?? 4;

      let observed = yield* getIp(resourceGroup, name);
      const settingsDiffer =
        observed !== undefined &&
        ((observed.dnsSettings?.domainNameLabel ?? undefined) !== news.domainNameLabel ||
          (observed.idleTimeoutInMinutes ?? 4) !== idleTimeoutInMinutes);
      if (observed === undefined || settingsDiffer) {
        const location = yield* resolveLocation(resourceGroup, news.location, observed?.location ?? output?.location);
        observed = yield* azure("publicIPAddresses.createOrUpdate", () =>
          client.publicIPAddresses.createOrUpdate(resourceGroup, name, {
            location,
            tags,
            sku: { name: "Standard", tier: "Regional" },
            publicIPAllocationMethod: "Static",
            publicIPAddressVersion: news.version ?? "IPv4",
            zones: news.zones,
            idleTimeoutInMinutes,
            dnsSettings: news.domainNameLabel ? { domainNameLabel: news.domainNameLabel } : undefined,
          }),
        );
      } else if (tagsDiffer(observed.tags, tags)) {
        observed = yield* azure("publicIPAddresses.updateTags", () =>
          client.publicIPAddresses.updateTags(resourceGroup, name, { tags }),
        );
      }
      return toAttrs(resourceGroup, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* networkClient;
      yield* ignoreNotFound(
        azure("publicIPAddresses.delete", () => client.publicIPAddresses.delete(output.resourceGroup, output.name)),
      ).pipe(
        // A gateway or firewall that just went away can hold on to its IP a little longer.
        retryWhile(
          hasCode("PublicIPAddressCannotBeDeleted", "InUsePublicIpAddressCannotBeDeleted", "AnotherOperationInProgress", "RetryableError"),
          { times: 30, spacing: "20 seconds" },
        ),
      );
    }),
  });
