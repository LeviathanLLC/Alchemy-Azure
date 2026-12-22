import type { NatGateway as SdkNatGateway } from "@azure/arm-network";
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

export interface NatGatewayProps {
  /** Resource group to create the gateway in. Changing it replaces the gateway. */
  resourceGroup: string;
  /** Name of the gateway. Generated when omitted. Changing it replaces the gateway. */
  name?: string;
  /**
   * Location of the gateway. Changing it replaces the gateway.
   * @default the resource group's location
   */
  location?: string;
  /** ARM IDs of the Standard public IP addresses that carry outbound traffic. */
  publicIpAddressIds: string[];
  /** TCP idle timeout in minutes (4-120). @default 4 */
  idleTimeoutInMinutes?: number;
  /** Availability zone, e.g. `["1"]`. Changing it replaces the gateway. */
  zones?: string[];
  /** User tags. */
  tags?: Record<string, string>;
}

export interface NatGatewayAttributes {
  /** Name of the gateway. */
  name: string;
  /** ARM ID of the gateway: pass it as a subnet's `natGatewayId`. */
  natGatewayId: string;
  /** Resource group of the gateway. */
  resourceGroup: string;
  /** Location of the gateway. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface NatGateway extends Resource<
  "Azure.Network.NatGateway",
  NatGatewayProps,
  NatGatewayAttributes,
  never,
  Providers
> {}

/**
 * A NAT gateway (`Microsoft.Network/natGateways`): fixed outbound IPs for
 * the subnets that use it.
 *
 * ### Creating a NAT Gateway
 * **Example:** Outbound through one static IP
 * ```typescript
 * const ip = yield* Azure.Network.PublicIPAddress("egress", { resourceGroup });
 * const nat = yield* Azure.Network.NatGateway("egress", {
 *   resourceGroup,
 *   publicIpAddressIds: [ip.publicIpAddressId],
 * });
 * ```
 *
 * @resource
 */
export const NatGateway = Resource<NatGateway>("Azure.Network.NatGateway");

const natName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 80 });

const getNat = (resourceGroup: string, name: string) =>
  Effect.flatMap(networkClient, (client) =>
    orUndefinedIfNotFound(azure("natGateways.get", () => client.natGateways.get(resourceGroup, name))),
  );

const ids = (list: Array<{ id?: string }> | string[] | undefined) =>
  JSON.stringify((list ?? []).map((x) => (typeof x === "string" ? x : (x.id ?? "")).toLowerCase()).sort());

const toAttrs = (resourceGroup: string, name: string, nat: SdkNatGateway): NatGatewayAttributes => ({
  name,
  natGatewayId: nat.id!,
  resourceGroup,
  location: nat.location ?? "",
  tags: userTags(nat.tags),
});

export const NatGatewayProvider = () =>
  Provider.succeed(NatGateway, {
    stables: ["name", "natGatewayId", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, ["zones"]);
    }),

    list: () =>
      listOwned(
        "Microsoft.Network/natGateways",
        (r) =>
          getNat(r.resourceGroup, r.name).pipe(
            Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o)),
          )
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* natName(id, olds.name));
      const observed = yield* getNat(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Network");
      const client = yield* networkClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* natName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const idleTimeoutInMinutes = news.idleTimeoutInMinutes ?? 4;

      let observed = yield* getNat(resourceGroup, name);
      if (
        observed === undefined ||
        ids(observed.publicIpAddresses) !== ids(news.publicIpAddressIds) ||
        (observed.idleTimeoutInMinutes ?? 4) !== idleTimeoutInMinutes
      ) {
        const location = yield* resolveLocation(resourceGroup, news.location, observed?.location ?? output?.location);
        observed = yield* azure("natGateways.createOrUpdate", () =>
          client.natGateways.createOrUpdate(resourceGroup, name, {
            location,
            tags,
            sku: { name: "Standard" },
            zones: news.zones,
            idleTimeoutInMinutes,
            publicIpAddresses: news.publicIpAddressIds.map((id) => ({ id })),
          }),
        );
      } else if (tagsDiffer(observed.tags, tags)) {
        observed = yield* azure("natGateways.updateTags", () =>
          client.natGateways.updateTags(resourceGroup, name, { tags }),
        );
      }
      return toAttrs(resourceGroup, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* networkClient;
      yield* ignoreNotFound(
        azure("natGateways.delete", () => client.natGateways.delete(output.resourceGroup, output.name)),
      );
    }),
  });
