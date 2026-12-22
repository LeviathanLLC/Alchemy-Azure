import type { PrivateZone, VirtualNetworkLink } from "@azure/arm-privatedns";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import {
  azure,
  desiredTags,
  ensureRegistered,
  fromDnsTags,
  ignoreNotFound,
  isOwned,
  orUndefinedIfNotFound,
  hasCode,
  physicalName,
  retryWhile,
  sameName,
  tagsDiffer,
  toDnsTags,
  userTags,
} from "../Arm.ts";
import type { Providers } from "../Providers.ts";
import { privateDnsClient } from "./Client.ts";
import { listOwned } from "../internal/List.ts";

// ---------------------------------------------------------------------------
// PrivateDnsZone

export interface PrivateDnsZoneProps {
  /** Resource group to create the zone in. Changing it replaces the zone. */
  resourceGroup: string;
  /**
   * The DNS zone name, e.g. `privatelink.blob.core.windows.net`, or your
   * own `internal.example.com`. Changing it replaces the zone.
   */
  name: string;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface PrivateDnsZoneAttributes {
  /** The zone name. */
  name: string;
  /** ARM ID of the zone: pass it to a private endpoint's `privateDnsZoneIds`. */
  privateDnsZoneId: string;
  /** Resource group of the zone. */
  resourceGroup: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface PrivateDnsZone extends Resource<
  "Azure.Network.PrivateDnsZone",
  PrivateDnsZoneProps,
  PrivateDnsZoneAttributes,
  never,
  Providers
> {}

/**
 * A private DNS zone (`Microsoft.Network/privateDnsZones`), resolvable from
 * the virtual networks linked to it with `Azure.Network.PrivateDnsZoneLink`.
 * Private DNS zones are global, so there is no location.
 *
 * ### Creating a Zone
 * **Example:** Zone for Key Vault private endpoints
 * ```typescript
 * const zone = yield* Azure.Network.PrivateDnsZone("vault-dns", {
 *   resourceGroup: group.resourceGroupName,
 *   name: "privatelink.vaultcore.azure.net",
 * });
 * ```
 *
 * @resource
 */
export const PrivateDnsZone = Resource<PrivateDnsZone>("Azure.Network.PrivateDnsZone");

const getZone = (resourceGroup: string, name: string) =>
  Effect.flatMap(privateDnsClient, (client) =>
    orUndefinedIfNotFound(azure("privateZones.get", () => client.privateZones.get(resourceGroup, name))),
  );

const zoneAttrs = (resourceGroup: string, name: string, zone: PrivateZone): PrivateDnsZoneAttributes => ({
  name,
  privateDnsZoneId: zone.id!,
  resourceGroup,
  tags: userTags(fromDnsTags(zone.tags)),
});

/** Replace when the zone's name or group changes; delete first, since the name is fixed. */
const replaceOnMove = (props: unknown, output: { resourceGroup: string; name: string } | undefined) => {
  if (output === undefined) return undefined;
  const news = props as { resourceGroup?: unknown; name?: unknown };
  for (const [value, current] of [
    [news.name, output.name],
    [news.resourceGroup, output.resourceGroup],
  ] as const) {
    if (value === undefined) continue;
    if (typeof value !== "string" || !sameName(value, current))
      return { action: "replace", deleteFirst: true } as const;
  }
  return undefined;
};

export const PrivateDnsZoneProvider = () =>
  Provider.succeed(PrivateDnsZone, {
    stables: ["name", "privateDnsZoneId", "resourceGroup"],

    diff: Effect.fn(function* ({ news, output }) {
      return replaceOnMove(news, output);
    }),

    list: () =>
      listOwned(
        "Microsoft.Network/privateDnsZones",
        (r) =>
          getZone(r.resourceGroup, r.name).pipe(
            Effect.map((o) => o && zoneAttrs(r.resourceGroup, r.name, o)),
          )
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? olds.name;
      const observed = yield* getZone(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = zoneAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, fromDnsTags(observed.tags))) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news }) {
      yield* ensureRegistered("Microsoft.Network");
      const client = yield* privateDnsClient;
      const { resourceGroup, name } = news;
      const tags = yield* desiredTags(id, news.tags);

      let observed = yield* getZone(resourceGroup, name);
      if (observed === undefined) {
        observed = yield* azure("privateZones.createOrUpdate", () =>
          client.privateZones.createOrUpdate(resourceGroup, name, { location: "global", tags: toDnsTags(tags) }),
        );
      } else if (tagsDiffer(fromDnsTags(observed.tags), tags)) {
        observed = yield* azure("privateZones.update", () =>
          client.privateZones.update(resourceGroup, name, { tags: toDnsTags(tags) }),
        );
      }
      return zoneAttrs(resourceGroup, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* privateDnsClient;
      // A just-deleted link can still count as nested for a few seconds.
      yield* ignoreNotFound(
        azure("privateZones.delete", () => client.privateZones.delete(output.resourceGroup, output.name)),
      ).pipe(retryWhile(hasCode("CannotDeleteResource"), { times: 12, spacing: "10 seconds" }));
    }),
  });

// ---------------------------------------------------------------------------
// PrivateDnsZoneLink

export interface PrivateDnsZoneLinkProps {
  /** Resource group of the zone. Changing it replaces the link. */
  resourceGroup: string;
  /** Name of the private DNS zone. Changing it replaces the link. */
  zone: string;
  /** Name of the link. Generated when omitted. Changing it replaces the link. */
  name?: string;
  /** ARM ID of the virtual network to link. Changing it replaces the link. */
  virtualNetworkId: string;
  /**
   * Register VMs of the network in the zone automatically. A network can
   * have auto-registration on at most one zone.
   * @default false
   */
  registrationEnabled?: boolean;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface PrivateDnsZoneLinkAttributes {
  /** Name of the link. */
  name: string;
  /** ARM ID of the link. */
  linkId: string;
  /** Name of the zone. */
  zone: string;
  /** Resource group of the zone. */
  resourceGroup: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface PrivateDnsZoneLink extends Resource<
  "Azure.Network.PrivateDnsZoneLink",
  PrivateDnsZoneLinkProps,
  PrivateDnsZoneLinkAttributes,
  never,
  Providers
> {}

/**
 * Links a private DNS zone to a virtual network
 * (`Microsoft.Network/privateDnsZones/virtualNetworkLinks`), so resources in
 * the network resolve the zone's records.
 *
 * ### Linking a Zone
 * **Example:** Resolve private endpoints from the app network
 * ```typescript
 * yield* Azure.Network.PrivateDnsZoneLink("vault-dns-link", {
 *   resourceGroup: group.resourceGroupName,
 *   zone: zone.name,
 *   virtualNetworkId: vnet.virtualNetworkId,
 * });
 * ```
 *
 * @resource
 */
export const PrivateDnsZoneLink = Resource<PrivateDnsZoneLink>("Azure.Network.PrivateDnsZoneLink");

const linkName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 80 });

const getLink = (resourceGroup: string, zone: string, name: string) =>
  Effect.flatMap(privateDnsClient, (client) =>
    orUndefinedIfNotFound(
      azure("virtualNetworkLinks.get", () => client.virtualNetworkLinks.get(resourceGroup, zone, name)),
    ),
  );

const linkAttrs = (
  resourceGroup: string,
  zone: string,
  name: string,
  link: VirtualNetworkLink,
): PrivateDnsZoneLinkAttributes => ({
  name,
  linkId: link.id!,
  zone,
  resourceGroup,
  tags: userTags(fromDnsTags(link.tags)),
});

export const PrivateDnsZoneLinkProvider = () =>
  Provider.succeed(PrivateDnsZoneLink, {
    stables: ["name", "linkId", "zone", "resourceGroup"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      for (const [key, current] of [
        ["name", output.name],
        ["zone", output.zone],
        ["resourceGroup", output.resourceGroup],
      ] as const) {
        if (n[key] === undefined) continue;
        if (typeof n[key] !== "string" || !sameName(n[key] as string, current))
          return { action: "replace", deleteFirst: true } as const;
      }
      if (typeof n.virtualNetworkId !== "string" || !sameName(n.virtualNetworkId, olds?.virtualNetworkId))
        // One link per zone and network: delete the old link first.
        return { action: "replace", deleteFirst: true } as const;
      return undefined;
    }),

    list: () =>
      listOwned(
        "Microsoft.Network/privateDnsZones/virtualNetworkLinks",
        (r) =>
          getLink(r.resourceGroup, r.parents[0]!, r.name).pipe(
            Effect.map((o) => o && linkAttrs(r.resourceGroup, r.parents[0]!, r.name, o)),
          )
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const zone = output?.zone ?? olds.zone;
      const name = output?.name ?? (yield* linkName(id, olds.name));
      const observed = yield* getLink(resourceGroup, zone, name);
      if (observed === undefined) return undefined;
      const attrs = linkAttrs(resourceGroup, zone, name, observed);
      return (yield* isOwned(id, fromDnsTags(observed.tags))) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* privateDnsClient;
      const { resourceGroup, zone } = news;
      const name = news.name ?? output?.name ?? (yield* linkName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const registrationEnabled = news.registrationEnabled ?? false;

      let observed = yield* getLink(resourceGroup, zone, name);
      if (observed === undefined || (observed.registrationEnabled ?? false) !== registrationEnabled) {
        observed = yield* azure("virtualNetworkLinks.createOrUpdate", () =>
          client.virtualNetworkLinks.createOrUpdate(resourceGroup, zone, name, {
            location: "global",
            tags: toDnsTags(tags),
            virtualNetwork: { id: news.virtualNetworkId },
            registrationEnabled,
          }),
        );
      } else if (tagsDiffer(fromDnsTags(observed.tags), tags)) {
        observed = yield* azure("virtualNetworkLinks.update", () =>
          client.virtualNetworkLinks.update(resourceGroup, zone, name, { tags: toDnsTags(tags) }),
        );
      }
      return linkAttrs(resourceGroup, zone, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* privateDnsClient;
      yield* ignoreNotFound(
        azure("virtualNetworkLinks.delete", () =>
          client.virtualNetworkLinks.delete(output.resourceGroup, output.zone, output.name),
        ),
      );
    }),
  });
