import type { AvailabilitySet as SdkAvailabilitySet } from "@azure/arm-compute";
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
import { listOwned } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { computeClient } from "./Client.ts";

export interface AvailabilitySetProps {
  /** Resource group to create the set in. Changing it replaces the set. */
  resourceGroup: string;
  /** Name of the set (1-80 characters). Generated when omitted. Changing it replaces the set. */
  name?: string;
  /**
   * Location of the set: the same as its VMs. Changing it replaces the set.
   * @default the resource group's location
   */
  location?: string;
  /**
   * Fault domains (separate racks, power and network), at most 2 or 3
   * depending on the region. Changing it replaces the set.
   * @default 2
   */
  platformFaultDomainCount?: number;
  /** Update domains (rebooted one at a time during maintenance), 1-20. Changing it replaces the set. @default 5 */
  platformUpdateDomainCount?: number;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface AvailabilitySetAttributes {
  /** Name of the set. */
  name: string;
  /** ARM ID of the set: use it as a VM's `availabilitySetId`. */
  availabilitySetId: string;
  /** Resource group of the set. */
  resourceGroup: string;
  /** Location of the set. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface AvailabilitySet extends Resource<
  "Azure.Compute.AvailabilitySet",
  AvailabilitySetProps,
  AvailabilitySetAttributes,
  never,
  Providers
> {}

/**
 * An availability set (`Microsoft.Compute/availabilitySets`, managed-disk
 * "Aligned" SKU): VMs placed in it are spread across fault and update
 * domains. VMs join at creation only (`availabilitySetId`), and a set can't
 * be deleted while it has members.
 *
 * ### Creating an Availability Set
 * **Example:** Two VMs on separate racks
 * ```typescript
 * const set = yield* Azure.Compute.AvailabilitySet("web", { resourceGroup });
 * for (const n of ["web-1", "web-2"]) {
 *   yield* Azure.Compute.VirtualMachine(n, {
 *     resourceGroup,
 *     subnetId: subnet.subnetId,
 *     sshPublicKey,
 *     availabilitySetId: set.availabilitySetId,
 *   });
 * }
 * ```
 *
 * @resource
 */
export const AvailabilitySet = Resource<AvailabilitySet>("Azure.Compute.AvailabilitySet");

const setName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 80 });

const getSet = (resourceGroup: string, name: string) =>
  Effect.flatMap(computeClient, (client) =>
    orUndefinedIfNotFound(azure("availabilitySets.get", () => client.availabilitySets.get(resourceGroup, name))),
  );

const toAttrs = (resourceGroup: string, name: string, set: SdkAvailabilitySet): AvailabilitySetAttributes => ({
  name,
  availabilitySetId: set.id!,
  resourceGroup,
  location: set.location,
  tags: userTags(set.tags),
});

export const AvailabilitySetProvider = () =>
  Provider.succeed(AvailabilitySet, {
    stables: ["name", "availabilitySetId", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, ["platformFaultDomainCount", "platformUpdateDomainCount"]);
    }),

    list: () =>
      listOwned("Microsoft.Compute/availabilitySets", (r) =>
        getSet(r.resourceGroup, r.name).pipe(Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o))),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* setName(id, olds.name));
      const observed = yield* getSet(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Compute");
      const client = yield* computeClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* setName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);

      let observed = yield* getSet(resourceGroup, name);
      if (observed === undefined) {
        const location = yield* resolveLocation(resourceGroup, news.location, output?.location);
        observed = yield* azure("availabilitySets.createOrUpdate", () =>
          client.availabilitySets.createOrUpdate(resourceGroup, name, {
            location,
            tags,
            sku: { name: "Aligned" },
            platformFaultDomainCount: news.platformFaultDomainCount ?? 2,
            platformUpdateDomainCount: news.platformUpdateDomainCount ?? 5,
          }),
        );
      } else if (tagsDiffer(observed.tags, tags)) {
        observed = yield* azure("availabilitySets.update", () =>
          client.availabilitySets.update(resourceGroup, name, { tags }),
        );
      }
      return toAttrs(resourceGroup, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* computeClient;
      // Members are released a little after their VM is deleted.
      yield* ignoreNotFound(
        azure("availabilitySets.delete", () => client.availabilitySets.delete(output.resourceGroup, output.name)),
      ).pipe(retryWhile(hasCode("OperationNotAllowed", "AvailabilitySetInUse", "Conflict"), { times: 12, spacing: "10 seconds" }));
    }),
  });
