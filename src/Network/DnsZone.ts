import type { RecordSet as SdkRecordSet, Zone } from "@azure/arm-dns";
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
  sameName,
  tagsDiffer,
  toDnsTags,
  userTags,
} from "../Arm.ts";
import { listNone, listOwned } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { dnsClient } from "./Client.ts";
import { fqdnOf, type PublicRecords, type RecordType, recordsView, toSdkRecords } from "./internal/Records.ts";

// ---------------------------------------------------------------------------
// DnsZone

export interface DnsZoneProps {
  /** Resource group to create the zone in. Changing it replaces the zone. */
  resourceGroup: string;
  /** The domain, e.g. `example.com` or `app.example.com`. Changing it replaces the zone. */
  name: string;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface DnsZoneAttributes {
  /** The domain. */
  name: string;
  /** ARM ID of the zone. */
  dnsZoneId: string;
  /** Azure DNS name servers: delegate the domain to them at the registrar (or with an NS record in the parent zone). */
  nameServers: string[];
  /** Resource group of the zone. */
  resourceGroup: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface DnsZone extends Resource<
  "Azure.Network.DnsZone",
  DnsZoneProps,
  DnsZoneAttributes,
  never,
  Providers
> {}

/**
 * A public DNS zone in Azure DNS (`Microsoft.Network/dnsZones`). Zones are
 * global. Deleting a zone deletes all its records.
 *
 * ### Hosting a Domain
 * **Example:** Zone plus the name servers to set at the registrar
 * ```typescript
 * const zone = yield* Azure.Network.DnsZone("domain", { resourceGroup, name: "example.com" });
 * // zone.nameServers -> ["ns1-01.azure-dns.com.", ...]
 * ```
 *
 * @resource
 */
export const DnsZone = Resource<DnsZone>("Azure.Network.DnsZone");

const getZone = (resourceGroup: string, name: string) =>
  Effect.flatMap(dnsClient, (client) =>
    orUndefinedIfNotFound(azure("zones.get", () => client.zones.get(resourceGroup, name))),
  );

const zoneAttrs = (resourceGroup: string, name: string, zone: Zone): DnsZoneAttributes => ({
  name,
  dnsZoneId: zone.id!,
  nameServers: zone.nameServers ?? [],
  resourceGroup,
  tags: userTags(fromDnsTags(zone.tags)),
});

/** Replace (delete first: the name is fixed) when any of `keys` changes. */
const replaceOn = (props: unknown, current: Record<string, string | undefined> | undefined) => {
  if (current === undefined) return undefined;
  const news = props as Record<string, unknown>;
  for (const [key, value] of Object.entries(current)) {
    if (news[key] === undefined || value === undefined) continue;
    if (typeof news[key] !== "string" || !sameName(news[key] as string, value))
      return { action: "replace", deleteFirst: true } as const;
  }
  return undefined;
};

export const DnsZoneProvider = () =>
  Provider.succeed(DnsZone, {
    stables: ["name", "dnsZoneId", "nameServers", "resourceGroup"],

    diff: Effect.fn(function* ({ news, output }) {
      return replaceOn(news, output && { name: output.name, resourceGroup: output.resourceGroup });
    }),

    list: () =>
      listOwned("Microsoft.Network/dnszones", (r) =>
        getZone(r.resourceGroup, r.name).pipe(Effect.map((o) => o && zoneAttrs(r.resourceGroup, r.name, o))),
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
      const client = yield* dnsClient;
      const { resourceGroup, name } = news;
      const tags = yield* desiredTags(id, news.tags);

      let observed = yield* getZone(resourceGroup, name);
      if (observed === undefined) {
        observed = yield* azure("zones.createOrUpdate", () =>
          client.zones.createOrUpdate(resourceGroup, name, { location: "global", zoneType: "Public", tags: toDnsTags(tags) }),
        );
      } else if (tagsDiffer(fromDnsTags(observed.tags), tags)) {
        observed = yield* azure("zones.update", () => client.zones.update(resourceGroup, name, { tags: toDnsTags(tags) }));
      }
      return zoneAttrs(resourceGroup, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* dnsClient;
      yield* ignoreNotFound(
        azure("zones.delete", () => client.zones.beginDeleteAndWait(output.resourceGroup, output.name)),
      );
    }),
  });

// ---------------------------------------------------------------------------
// DnsRecordSet

export type DnsRecordSetProps = {
  /** Resource group of the zone. Changing it replaces the record set. */
  resourceGroup: string;
  /** The zone's domain. Changing it replaces the record set. */
  zone: string;
  /** Name relative to the zone (`www`, `_acme-challenge`), or `@` for the apex. Changing it replaces it. */
  name: string;
  /** Time to live in seconds. @default 3600 */
  ttl?: number;
} & PublicRecords;

export interface DnsRecordSetAttributes {
  /** Relative name. */
  name: string;
  /** Record type. */
  type: string;
  /** Fully qualified name, e.g. `www.example.com`. */
  fqdn: string;
  /** ARM ID of the record set. */
  recordSetId: string;
  /** The zone's domain. */
  zone: string;
  /** Resource group of the zone. */
  resourceGroup: string;
}

export interface DnsRecordSet extends Resource<
  "Azure.Network.DnsRecordSet",
  DnsRecordSetProps,
  DnsRecordSetAttributes,
  never,
  Providers
> {}

/**
 * A record set in a public Azure DNS zone (`Microsoft.Network/dnsZones/<type>`):
 * all records of one type at one name. Alchemy marks its record sets in
 * their metadata, so an existing record set isn't taken over silently.
 *
 * ### Pointing a Name at a Web App
 * **Example:** CNAME plus the ownership TXT record App Service checks
 * ```typescript
 * yield* Azure.Network.DnsRecordSet("www", {
 *   resourceGroup, zone: zone.name, name: "www", type: "CNAME", records: app.defaultHostName,
 * });
 * yield* Azure.Network.DnsRecordSet("www-verify", {
 *   resourceGroup, zone: zone.name, name: "asuid.www", type: "TXT", records: [app.customDomainVerificationId],
 * });
 * ```
 *
 * ### Apex Alias
 * **Example:** The bare domain follows a public IP
 * ```typescript
 * yield* Azure.Network.DnsRecordSet("apex", {
 *   resourceGroup, zone: zone.name, name: "@", type: "A", targetResourceId: ip.publicIpAddressId,
 * });
 * ```
 *
 * @resource
 */
export const DnsRecordSet = Resource<DnsRecordSet>("Azure.Network.DnsRecordSet");

const getRecordSet = (resourceGroup: string, zone: string, name: string, type: RecordType) =>
  Effect.flatMap(dnsClient, (client) =>
    orUndefinedIfNotFound(azure("recordSets.get", () => client.recordSets.get(resourceGroup, zone, name, type))),
  );

const recordAttrs = (resourceGroup: string, zone: string, name: string, type: string, r: SdkRecordSet): DnsRecordSetAttributes => ({
  name,
  type,
  fqdn: fqdnOf(name, zone),
  recordSetId: r.id!,
  zone,
  resourceGroup,
});

export const DnsRecordSetProvider = () =>
  Provider.succeed(DnsRecordSet, {
    stables: ["name", "type", "fqdn", "recordSetId", "zone", "resourceGroup"],

    diff: Effect.fn(function* ({ news, output }) {
      // A CNAME can't share a name with other records: always delete first.
      return replaceOn(
        news,
        output && { name: output.name, type: output.type, zone: output.zone, resourceGroup: output.resourceGroup },
      );
    }),

    // Record sets go with their zone.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const zone = output?.zone ?? olds.zone;
      const name = output?.name ?? olds.name;
      const type = (output?.type ?? olds.type) as RecordType;
      const observed = yield* getRecordSet(resourceGroup, zone, name, type);
      if (observed === undefined) return undefined;
      const attrs = recordAttrs(resourceGroup, zone, name, type, observed);
      return (yield* isOwned(id, fromDnsTags(observed.metadata))) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news }) {
      const client = yield* dnsClient;
      const { resourceGroup, zone, name, type } = news;
      const metadata = toDnsTags(yield* desiredTags(id, undefined));
      const ttl = news.ttl ?? 3600;
      const desired = toSdkRecords(news);

      let observed = yield* getRecordSet(resourceGroup, zone, name, type);
      if (
        observed === undefined ||
        recordsView(type, observed) !== recordsView(type, desired) ||
        observed.ttl !== ttl ||
        tagsDiffer(fromDnsTags(observed.metadata), fromDnsTags(metadata))
      ) {
        observed = yield* azure("recordSets.createOrUpdate", () =>
          client.recordSets.createOrUpdate(resourceGroup, zone, name, type, { ttl, metadata, ...desired }),
        );
      }
      return recordAttrs(resourceGroup, zone, name, type, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* dnsClient;
      yield* ignoreNotFound(
        azure("recordSets.delete", () =>
          client.recordSets.delete(output.resourceGroup, output.zone, output.name, output.type as RecordType),
        ),
      );
    }),
  });
