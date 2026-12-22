import type { Disk, DiskUpdate } from "@azure/arm-compute";
import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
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

export type DiskSku =
  | "Standard_LRS"
  | "StandardSSD_LRS"
  | "Premium_LRS"
  | "StandardSSD_ZRS"
  | "Premium_ZRS"
  | "PremiumV2_LRS"
  | "UltraSSD_LRS";

export interface ManagedDiskProps {
  /** Resource group to create the disk in. Changing it replaces the disk. */
  resourceGroup: string;
  /** Name of the disk (1-80 characters). Generated when omitted. Changing it replaces the disk. */
  name?: string;
  /**
   * Location of the disk: the same as the VMs it attaches to. Changing it replaces the disk.
   * @default the resource group's location
   */
  location?: string;
  /**
   * Size in GiB. Growing happens in place (some disk types only while
   * detached or with the VM deallocated); shrinking replaces the disk, and
   * its data is lost.
   */
  diskSizeGB: number;
  /**
   * Disk type. Changes in place, but Azure only allows it while the disk is
   * detached or its VM is deallocated.
   * @default "Standard_LRS"
   */
  sku?: DiskSku;
  /** Availability zone, e.g. `"1"`: the same as the VM's. Changing it replaces the disk. */
  zone?: string;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface ManagedDiskAttributes {
  /** Name of the disk. */
  name: string;
  /** ARM ID of the disk: use it in a VM's `dataDisks`. */
  diskId: string;
  /** Resource group of the disk. */
  resourceGroup: string;
  /** Location of the disk. */
  location: string;
  /** Size in GiB. */
  diskSizeGB: number;
  /** Disk type. */
  sku: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface ManagedDisk extends Resource<
  "Azure.Compute.ManagedDisk",
  ManagedDiskProps,
  ManagedDiskAttributes,
  never,
  Providers
> {}

/**
 * An empty managed data disk (`Microsoft.Compute/disks`). Attach it to a VM
 * with `Azure.Compute.VirtualMachine`'s `dataDisks`; the disk outlives the
 * VM and is deleted only with this resource.
 *
 * ### Creating a Disk
 * **Example:** 64 GiB data disk attached at LUN 0
 * ```typescript
 * const data = yield* Azure.Compute.ManagedDisk("data", {
 *   resourceGroup,
 *   diskSizeGB: 64,
 *   sku: "StandardSSD_LRS",
 * });
 * const vm = yield* Azure.Compute.VirtualMachine("vm", {
 *   resourceGroup,
 *   subnetId: subnet.subnetId,
 *   sshPublicKey,
 *   dataDisks: [{ diskId: data.diskId, lun: 0 }],
 * });
 * ```
 *
 * @resource
 */
export const ManagedDisk = Resource<ManagedDisk>("Azure.Compute.ManagedDisk");

const diskName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 80 });

const getDisk = (resourceGroup: string, name: string) =>
  Effect.flatMap(computeClient, (client) =>
    orUndefinedIfNotFound(azure("disks.get", () => client.disks.get(resourceGroup, name))),
  );

const toAttrs = (resourceGroup: string, name: string, disk: Disk): ManagedDiskAttributes => ({
  name,
  diskId: disk.id!,
  resourceGroup,
  location: disk.location,
  diskSizeGB: disk.diskSizeGB ?? 0,
  sku: disk.sku?.name ?? "",
  tags: userTags(disk.tags),
});

/** A disk still attached, or still detaching from a deleted VM, can't be deleted or changed yet. */
const retryAttached = retryWhile(
  hasCode("OperationNotAllowed", "DiskBeingDetached", "AttachDiskWhileBeingDetached", "Conflict", "RetryableError"),
  { times: 18, spacing: "10 seconds" },
);

export const ManagedDiskProvider = () =>
  Provider.succeed(ManagedDisk, {
    stables: ["name", "diskId", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      const placed = armDiff(news, output, olds, ["zone"]);
      if (placed !== undefined) return placed;
      // A disk can't shrink.
      const size = (news as Record<string, unknown>).diskSizeGB;
      if (output !== undefined && isResolved(size) && typeof size === "number" && size < output.diskSizeGB) {
        return { action: "replace", deleteFirst: typeof (news as Record<string, unknown>).name === "string" } as const;
      }
      return undefined;
    }),

    list: () =>
      listOwned("Microsoft.Compute/disks", (r) =>
        getDisk(r.resourceGroup, r.name).pipe(Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o))),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* diskName(id, olds.name));
      const observed = yield* getDisk(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Compute");
      const client = yield* computeClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* diskName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const sku = news.sku ?? "Standard_LRS";

      let observed = yield* getDisk(resourceGroup, name);
      if (observed === undefined) {
        const location = yield* resolveLocation(resourceGroup, news.location, output?.location);
        observed = yield* azure("disks.createOrUpdate", () =>
          client.disks.createOrUpdate(resourceGroup, name, {
            location,
            tags,
            sku: { name: sku },
            zones: news.zone ? [news.zone] : undefined,
            creationData: { createOption: "Empty" },
            diskSizeGB: news.diskSizeGB,
          }),
        );
      } else {
        const patch: DiskUpdate = {
          ...((observed.diskSizeGB ?? 0) < news.diskSizeGB ? { diskSizeGB: news.diskSizeGB } : {}),
          ...((observed.sku?.name ?? "").toLowerCase() !== sku.toLowerCase() ? { sku: { name: sku } } : {}),
          ...(tagsDiffer(observed.tags, tags) ? { tags } : {}),
        };
        if (Object.keys(patch).length > 0) {
          observed = yield* azure("disks.update", () => client.disks.update(resourceGroup, name, patch)).pipe(
            retryAttached,
          );
        }
      }
      return toAttrs(resourceGroup, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* computeClient;
      yield* ignoreNotFound(
        azure("disks.delete", () => client.disks.delete(output.resourceGroup, output.name)),
      ).pipe(retryAttached);
    }),
  });
