import type { RecordSet as SdkRecordSet } from "@azure/arm-privatedns";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import {
  azure,
  desiredTags,
  fromDnsTags,
  ignoreNotFound,
  isOwned,
  orUndefinedIfNotFound,
  sameName,
  tagsDiffer,
  toDnsTags,
} from "../Arm.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { privateDnsClient } from "./Client.ts";
import { type CommonRecords, fqdnOf, recordsView, toSdkRecords } from "./internal/Records.ts";

export type PrivateDnsRecordSetProps = {
  /** Resource group of the private zone. Changing it replaces the record set. */
  resourceGroup: string;
  /** Name of the private zone. Changing it replaces the record set. */
  zone: string;
  /** Name relative to the zone, or `@` for the apex. Changing it replaces it. */
  name: string;
  /** Time to live in seconds. @default 3600 */
  ttl?: number;
} & CommonRecords;

export interface PrivateDnsRecordSetAttributes {
  /** Relative name. */
  name: string;
  /** Record type. */
  type: string;
  /** Fully qualified name. */
  fqdn: string;
  /** ARM ID of the record set. */
  recordSetId: string;
  /** Name of the zone. */
  zone: string;
  /** Resource group of the zone. */
  resourceGroup: string;
}

export interface PrivateDnsRecordSet extends Resource<
  "Azure.Network.PrivateDnsRecordSet",
  PrivateDnsRecordSetProps,
  PrivateDnsRecordSetAttributes,
  never,
  Providers
> {}

/**
 * A record set in a private DNS zone (`Microsoft.Network/privateDnsZones/<type>`),
 * resolvable from the networks linked to the zone.
 *
 * ### Naming an Internal Service
 * **Example:** `api.internal.example` to an internal load balancer
 * ```typescript
 * const zone = yield* Azure.Network.PrivateDnsZone("internal", { resourceGroup, name: "internal.example" });
 * yield* Azure.Network.PrivateDnsRecordSet("api", {
 *   resourceGroup, zone: zone.name, name: "api", type: "A",
 *   records: [lb.frontendPrivateIpAddresses.internal],
 * });
 * ```
 *
 * @resource
 */
export const PrivateDnsRecordSet = Resource<PrivateDnsRecordSet>("Azure.Network.PrivateDnsRecordSet");

const getRecordSet = (resourceGroup: string, zone: string, name: string, type: CommonRecords["type"]) =>
  Effect.flatMap(privateDnsClient, (client) =>
    orUndefinedIfNotFound(azure("recordSets.get", () => client.recordSets.get(resourceGroup, zone, type, name))),
  );

const toAttrs = (
  resourceGroup: string,
  zone: string,
  name: string,
  type: string,
  r: SdkRecordSet,
): PrivateDnsRecordSetAttributes => ({
  name,
  type,
  fqdn: fqdnOf(name, zone),
  recordSetId: r.id!,
  zone,
  resourceGroup,
});

export const PrivateDnsRecordSetProvider = () =>
  Provider.succeed(PrivateDnsRecordSet, {
    stables: ["name", "type", "fqdn", "recordSetId", "zone", "resourceGroup"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      for (const [key, value] of [
        ["name", output.name],
        ["type", output.type],
        ["zone", output.zone],
        ["resourceGroup", output.resourceGroup],
      ] as const) {
        if (n[key] === undefined) continue;
        if (typeof n[key] !== "string" || !sameName(n[key] as string, value))
          return { action: "replace", deleteFirst: true } as const;
      }
      return undefined;
    }),

    // Record sets go with their zone.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const zone = output?.zone ?? olds.zone;
      const name = output?.name ?? olds.name;
      const type = (output?.type ?? olds.type) as CommonRecords["type"];
      const observed = yield* getRecordSet(resourceGroup, zone, name, type);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, zone, name, type, observed);
      return (yield* isOwned(id, fromDnsTags(observed.metadata))) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news }) {
      const client = yield* privateDnsClient;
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
          client.recordSets.createOrUpdate(resourceGroup, zone, type, name, { ttl, metadata, ...desired }),
        );
      }
      return toAttrs(resourceGroup, zone, name, type, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* privateDnsClient;
      yield* ignoreNotFound(
        azure("recordSets.delete", () =>
          client.recordSets.delete(output.resourceGroup, output.zone, output.type as CommonRecords["type"], output.name),
        ),
      );
    }),
  });
