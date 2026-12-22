import type { PrivateEndpoint as SdkPrivateEndpoint } from "@azure/arm-network";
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
import { armDiff } from "../internal/Diff.ts";
import type { Providers } from "../Providers.ts";
import { networkClient } from "./Client.ts";
import { listOwned } from "../internal/List.ts";

export interface PrivateEndpointProps {
  /** Resource group to create the endpoint in. Changing it replaces the endpoint. */
  resourceGroup: string;
  /** Name of the endpoint. Generated when omitted. Changing it replaces the endpoint. */
  name?: string;
  /**
   * Location; must match the subnet's network. Changing it replaces the endpoint.
   * @default the resource group's location
   */
  location?: string;
  /** ARM ID of the subnet the endpoint's NIC goes in. Changing it replaces the endpoint. */
  subnetId: string;
  /** ARM ID of the target: a storage account, vault, SQL server, Cosmos account, ... Changing it replaces the endpoint. */
  privateLinkServiceId: string;
  /**
   * Sub-resources to expose, e.g. `["blob"]`, `["vault"]`, `["sqlServer"]`,
   * `["Sql"]` (Cosmos), `["namespace"]` (Service Bus/Event Hubs),
   * `["postgresqlServer"]`. Changing them replaces the endpoint.
   */
  groupIds: string[];
  /**
   * Private DNS zones to register the endpoint's IPs in, e.g. the ID of an
   * `Azure.Network.PrivateDnsZone` named `privatelink.blob.core.windows.net`.
   * Without them, clients only reach the endpoint by IP or custom DNS.
   */
  privateDnsZoneIds?: string[];
  /** User tags. */
  tags?: Record<string, string>;
}

export interface PrivateEndpointAttributes {
  /** Name of the endpoint. */
  name: string;
  /** ARM ID of the endpoint. */
  privateEndpointId: string;
  /** Private IP addresses assigned to the endpoint. */
  ipAddresses: string[];
  /** Resource group of the endpoint. */
  resourceGroup: string;
  /** Location of the endpoint. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface PrivateEndpoint extends Resource<
  "Azure.Network.PrivateEndpoint",
  PrivateEndpointProps,
  PrivateEndpointAttributes,
  never,
  Providers
> {}

/**
 * A private endpoint (`Microsoft.Network/privateEndpoints`): a private IP in
 * your network for a PaaS resource, with an optional DNS zone group so the
 * service's normal hostname resolves to it inside the network.
 *
 * The connection is auto-approved when the deployer may approve it on the
 * target (same subscription, Contributor or Owner). Disable public network
 * access on the target separately.
 *
 * ### Making a Storage Account Private
 * **Example:** Blob endpoint with private DNS
 * ```typescript
 * const zone = yield* Azure.Network.PrivateDnsZone("blob-dns", {
 *   resourceGroup,
 *   name: "privatelink.blob.core.windows.net",
 * });
 * yield* Azure.Network.PrivateDnsZoneLink("blob-dns-link", {
 *   resourceGroup,
 *   zone: zone.name,
 *   virtualNetworkId: vnet.virtualNetworkId,
 * });
 * yield* Azure.Network.PrivateEndpoint("blob", {
 *   resourceGroup,
 *   subnetId: endpoints.subnetId,
 *   privateLinkServiceId: account.storageAccountId,
 *   groupIds: ["blob"],
 *   privateDnsZoneIds: [zone.privateDnsZoneId],
 * });
 * ```
 *
 * @resource
 */
export const PrivateEndpoint = Resource<PrivateEndpoint>("Azure.Network.PrivateEndpoint");

/** The endpoint's DNS zone group: one per endpoint, so a fixed name. */
const ZONE_GROUP = "default";

const endpointName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 64 });

const getEndpoint = (resourceGroup: string, name: string) =>
  Effect.flatMap(networkClient, (client) =>
    orUndefinedIfNotFound(azure("privateEndpoints.get", () => client.privateEndpoints.get(resourceGroup, name))),
  );

const sortedLower = (ids: Array<string | undefined>) =>
  JSON.stringify(ids.map((id) => (id ?? "").toLowerCase()).sort());

const toAttrs = (resourceGroup: string, name: string, pe: SdkPrivateEndpoint): PrivateEndpointAttributes => ({
  name,
  privateEndpointId: pe.id!,
  ipAddresses: [
    ...new Set([
      ...(pe.customDnsConfigs ?? []).flatMap((c) => c.ipAddresses ?? []),
      ...(pe.ipConfigurations ?? []).flatMap((c) => (c.privateIPAddress ? [c.privateIPAddress] : [])),
    ]),
  ],
  resourceGroup,
  location: pe.location ?? "",
  tags: userTags(pe.tags),
});

export const PrivateEndpointProvider = () =>
  Provider.succeed(PrivateEndpoint, {
    stables: ["name", "privateEndpointId", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, ["subnetId", "privateLinkServiceId", "groupIds"]);
    }),

    list: () =>
      listOwned(
        "Microsoft.Network/privateEndpoints",
        (r) =>
          getEndpoint(r.resourceGroup, r.name).pipe(
            Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o)),
          )
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* endpointName(id, olds.name));
      const observed = yield* getEndpoint(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Network");
      const client = yield* networkClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* endpointName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);

      let observed = yield* getEndpoint(resourceGroup, name);
      if (observed === undefined) {
        const location = yield* resolveLocation(resourceGroup, news.location, output?.location);
        observed = yield* azure("privateEndpoints.createOrUpdate", () =>
          client.privateEndpoints.createOrUpdate(resourceGroup, name, {
            location,
            tags,
            subnet: { id: news.subnetId },
            privateLinkServiceConnections: [
              { name, privateLinkServiceId: news.privateLinkServiceId, groupIds: news.groupIds },
            ],
          }),
        );
      } else if (tagsDiffer(observed.tags, tags)) {
        // Private endpoints have no PATCH: PUT the observed endpoint with new tags.
        const current = observed;
        observed = yield* azure("privateEndpoints.createOrUpdate", () =>
          client.privateEndpoints.createOrUpdate(resourceGroup, name, { ...current, tags }),
        );
      }

      // DNS zone group: sync to the desired zone set.
      const zoneIds = news.privateDnsZoneIds ?? [];
      const group = yield* orUndefinedIfNotFound(
        azure("privateDnsZoneGroups.get", () => client.privateDnsZoneGroups.get(resourceGroup, name, ZONE_GROUP)),
      );
      const observedZoneIds = (group?.privateDnsZoneConfigs ?? []).map((c) => c.privateDnsZoneId);
      if (zoneIds.length === 0) {
        if (group !== undefined) {
          yield* ignoreNotFound(
            azure("privateDnsZoneGroups.delete", () =>
              client.privateDnsZoneGroups.delete(resourceGroup, name, ZONE_GROUP),
            ),
          );
        }
      } else if (group === undefined || sortedLower(observedZoneIds) !== sortedLower(zoneIds)) {
        yield* azure("privateDnsZoneGroups.createOrUpdate", () =>
          client.privateDnsZoneGroups.createOrUpdate(resourceGroup, name, ZONE_GROUP, {
            privateDnsZoneConfigs: zoneIds.map((privateDnsZoneId) => ({
              // Config names must be unique and may not contain dots.
              name: privateDnsZoneId.split("/").pop()!.replace(/\./g, "-"),
              privateDnsZoneId,
            })),
          }),
        );
      }
      return toAttrs(resourceGroup, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* networkClient;
      yield* ignoreNotFound(
        azure("privateEndpoints.delete", () => client.privateEndpoints.delete(output.resourceGroup, output.name)),
      );
    }),
  });
