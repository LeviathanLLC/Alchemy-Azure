import type {
  VirtualMachineScaleSet as SdkScaleSet,
  VirtualMachineScaleSetNetworkConfiguration,
  VirtualMachineScaleSetUpdate,
} from "@azure/arm-compute";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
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
import {
  DEFAULT_SIZE,
  type VirtualMachineImage,
  identityFor,
  identityMatches,
  imageReference,
  linuxOsProfile,
  sortedIds,
} from "./internal/Shared.ts";

export interface VirtualMachineScaleSetProps {
  /** Resource group to create the scale set (and its VMs) in. Changing it replaces the scale set. */
  resourceGroup: string;
  /** Name of the scale set: 1-64 letters, digits and hyphens. Generated when omitted. Changing it replaces it. */
  name?: string;
  /**
   * Location of the scale set. Changing it replaces it.
   * @default the resource group's location
   */
  location?: string;
  /**
   * VM size. A change applies to new instances; existing ones keep their
   * size until they're reimaged or replaced (with `upgradeMode: "Manual"`).
   * @default "Standard_B2ats_v2"
   */
  size?: string;
  /** Number of instances. Scales in place. @default 1 */
  capacity?: number;
  /** ARM ID of the subnet the instances' network interfaces join. */
  subnetId: string;
  /** ARM ID of a network security group for the instances' network interfaces. */
  networkSecurityGroupId?: string;
  /** ARM IDs of load balancer backend pools the instances join. */
  loadBalancerBackendPoolIds?: string[];
  /** ARM IDs of application security groups the instances belong to. */
  applicationSecurityGroupIds?: string[];
  /** Accelerated networking (needs a size that supports it). @default false */
  enableAcceleratedNetworking?: boolean;
  /**
   * Linux marketplace image. Changing it replaces the scale set.
   * @default Ubuntu Server 24.04 LTS
   */
  image?: VirtualMachineImage;
  /** Admin user name. Changing it replaces the scale set. @default "azureuser" */
  adminUsername?: string;
  /** SSH public key for the admin user. Changing it replaces the scale set. */
  sshPublicKey?: string;
  /** Admin password, set at creation only. Give `sshPublicKey`, `adminPassword` or both. */
  adminPassword?: Redacted.Redacted<string>;
  /** cloud-init / custom data as plain text. Changing it replaces the scale set. */
  customData?: string;
  /** OS disk type. Changing it replaces the scale set. @default "StandardSSD_LRS" */
  osDiskType?: "Standard_LRS" | "StandardSSD_LRS" | "Premium_LRS" | "StandardSSD_ZRS" | "Premium_ZRS";
  /** OS disk size in GiB. Changing it replaces the scale set. @default the image's size */
  osDiskSizeGB?: number;
  /** Availability zones to spread instances across, e.g. `["1", "2", "3"]`. Changing them replaces the scale set. */
  zones?: string[];
  /**
   * Fault domains to spread instances across; 1 lets Azure spread them as
   * widely as it can. Changing it replaces the scale set.
   * @default 1
   */
  platformFaultDomainCount?: number;
  /**
   * How model changes reach existing instances: `Manual` leaves them until
   * you reimage them, `Automatic` updates them right away.
   * @default "Manual"
   */
  upgradeMode?: "Manual" | "Automatic";
  /** `Spot` instances run on spare capacity and may be evicted. Changing it replaces the scale set. @default "Regular" */
  priority?: "Regular" | "Spot";
  /**
   * ARM IDs of user-assigned managed identities for the instances. Flexible
   * scale sets don't support a system-assigned identity.
   */
  userAssignedIdentityIds?: string[];
  /** User tags. */
  tags?: Record<string, string>;
}

export interface VirtualMachineScaleSetAttributes {
  /** Name of the scale set. */
  name: string;
  /** ARM ID of the scale set. */
  scaleSetId: string;
  /** Azure's unique ID of the scale set. */
  uniqueId: string;
  /** Resource group of the scale set. */
  resourceGroup: string;
  /** Location of the scale set. */
  location: string;
  /** VM size of new instances. */
  size: string;
  /** Number of instances. */
  capacity: number;
  /** User tags. */
  tags: Record<string, string>;
}

export interface VirtualMachineScaleSet extends Resource<
  "Azure.Compute.VirtualMachineScaleSet",
  VirtualMachineScaleSetProps,
  VirtualMachineScaleSetAttributes,
  never,
  Providers
> {}

/**
 * A Linux virtual machine scale set with Flexible orchestration
 * (`Microsoft.Compute/virtualMachineScaleSets`): identical VMs, scaled by
 * `capacity`, each with its own network interface and OS disk, deleted with
 * the scale set.
 *
 * ### Creating a Scale Set
 * **Example:** Two web servers behind a load balancer
 * ```typescript
 * const web = yield* Azure.Compute.VirtualMachineScaleSet("web", {
 *   resourceGroup,
 *   subnetId: subnet.subnetId,
 *   capacity: 2,
 *   sshPublicKey,
 *   loadBalancerBackendPoolIds: [lb.backendPoolIds.web],
 *   customData: "#cloud-config\npackages: [nginx]\n",
 * });
 * ```
 *
 * @resource
 */
export const VirtualMachineScaleSet = Resource<VirtualMachineScaleSet>("Azure.Compute.VirtualMachineScaleSet");

export class MissingScaleSetCredentials extends Data.TaggedError("Azure.Compute.MissingScaleSetCredentials")<{
  readonly message: string;
}> {}

const scaleSetName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 64 });

const getScaleSet = (resourceGroup: string, name: string) =>
  Effect.flatMap(computeClient, (client) =>
    orUndefinedIfNotFound(
      azure("virtualMachineScaleSets.get", () => client.virtualMachineScaleSets.get(resourceGroup, name)),
    ),
  );

const toAttrs = (resourceGroup: string, name: string, set: SdkScaleSet): VirtualMachineScaleSetAttributes => ({
  name,
  scaleSetId: set.id!,
  uniqueId: set.uniqueId ?? "",
  resourceGroup,
  location: set.location,
  size: set.sku?.name ?? "",
  capacity: set.sku?.capacity ?? 0,
  tags: userTags(set.tags),
});

/** Flexible scale sets need a network API version to create the instances' NICs. */
const NETWORK_API_VERSION = "2020-11-01";

const desiredNetwork = (name: string, news: VirtualMachineScaleSetProps): VirtualMachineScaleSetNetworkConfiguration[] => [
  {
    name: "nic",
    primary: true,
    enableAcceleratedNetworking: news.enableAcceleratedNetworking ?? false,
    deleteOption: "Delete",
    networkSecurityGroup: news.networkSecurityGroupId ? { id: news.networkSecurityGroupId } : undefined,
    ipConfigurations: [
      {
        name: "ipconfig1",
        primary: true,
        subnet: { id: news.subnetId },
        loadBalancerBackendAddressPools: (news.loadBalancerBackendPoolIds ?? []).map((id) => ({ id })),
        applicationSecurityGroups: (news.applicationSecurityGroupIds ?? []).map((id) => ({ id })),
      },
    ],
  },
];

const networkView = (configs: VirtualMachineScaleSetNetworkConfiguration[] | undefined) =>
  (configs ?? []).map((c) => {
    const ip = c.ipConfigurations?.[0];
    return {
      accelerated: c.enableAcceleratedNetworking ?? false,
      nsg: (c.networkSecurityGroup?.id ?? "").toLowerCase(),
      subnet: (ip?.subnet?.id ?? "").toLowerCase(),
      pools: sortedIds(ip?.loadBalancerBackendAddressPools),
      asgs: sortedIds(ip?.applicationSecurityGroups),
    };
  });

/** Writes collide with Azure still placing or deleting instances. */
const retryBusy = retryWhile(hasCode("OperationNotAllowed", "AnotherOperationInProgress", "RetryableError", "Conflict"), {
  times: 18,
  spacing: "10 seconds",
});

export const VirtualMachineScaleSetProvider = () =>
  Provider.succeed(VirtualMachineScaleSet, {
    stables: ["name", "scaleSetId", "uniqueId", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, [
        "image",
        "adminUsername",
        "sshPublicKey",
        "customData",
        "osDiskType",
        "osDiskSizeGB",
        "zones",
        "platformFaultDomainCount",
        "priority",
      ]);
    }),

    list: () =>
      listOwned("Microsoft.Compute/virtualMachineScaleSets", (r) =>
        getScaleSet(r.resourceGroup, r.name).pipe(Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o))),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* scaleSetName(id, olds.name));
      const observed = yield* getScaleSet(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Compute");
      const client = yield* computeClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* scaleSetName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const size = news.size ?? DEFAULT_SIZE;
      const capacity = news.capacity ?? 1;
      const identity = identityFor({ userAssigned: news.userAssignedIdentityIds });
      const upgradeMode = news.upgradeMode ?? "Manual";
      const network = desiredNetwork(name, news);

      let observed = yield* getScaleSet(resourceGroup, name);
      if (observed === undefined) {
        if (news.sshPublicKey === undefined && news.adminPassword === undefined) {
          return yield* new MissingScaleSetCredentials({
            message: `VirtualMachineScaleSet '${id}': set sshPublicKey, adminPassword or both`,
          });
        }
        const location = yield* resolveLocation(resourceGroup, news.location, output?.location);
        const spot = news.priority === "Spot";
        observed = yield* azure("virtualMachineScaleSets.createOrUpdate", () =>
          client.virtualMachineScaleSets.createOrUpdate(resourceGroup, name, {
            location,
            tags,
            zones: news.zones,
            identity,
            sku: { name: size, capacity },
            orchestrationMode: "Flexible",
            platformFaultDomainCount: news.platformFaultDomainCount ?? 1,
            singlePlacementGroup: false,
            upgradePolicy: { mode: upgradeMode },
            virtualMachineProfile: {
              priority: spot ? "Spot" : undefined,
              evictionPolicy: spot ? "Deallocate" : undefined,
              billingProfile: spot ? { maxPrice: -1 } : undefined,
              storageProfile: {
                imageReference: imageReference(news.image),
                osDisk: {
                  createOption: "FromImage",
                  deleteOption: "Delete",
                  diskSizeGB: news.osDiskSizeGB,
                  managedDisk: { storageAccountType: news.osDiskType ?? "StandardSSD_LRS" },
                },
              },
              osProfile: linuxOsProfile({
                computerNamePrefix: name.slice(0, 15).replace(/-+$/, ""),
                adminUsername: news.adminUsername ?? "azureuser",
                adminPassword: news.adminPassword ? Redacted.value(news.adminPassword) : undefined,
                sshPublicKey: news.sshPublicKey,
                customData: news.customData,
              }),
              networkProfile: { networkApiVersion: NETWORK_API_VERSION, networkInterfaceConfigurations: network },
            },
          }),
        ).pipe(retryBusy);
      } else {
        const networkDiffers =
          JSON.stringify(networkView(observed.virtualMachineProfile?.networkProfile?.networkInterfaceConfigurations)) !==
          JSON.stringify(networkView(network));
        const patch: VirtualMachineScaleSetUpdate = {
          ...((observed.sku?.name ?? "").toLowerCase() !== size.toLowerCase() || observed.sku?.capacity !== capacity
            ? { sku: { name: size, capacity } }
            : {}),
          ...(tagsDiffer(observed.tags, tags) ? { tags } : {}),
          ...(!identityMatches(observed.identity, identity) ? { identity } : {}),
          ...((observed.upgradePolicy?.mode ?? "Manual") !== upgradeMode ? { upgradePolicy: { mode: upgradeMode } } : {}),
          ...(networkDiffers
            ? {
                virtualMachineProfile: {
                  networkProfile: { networkApiVersion: NETWORK_API_VERSION, networkInterfaceConfigurations: network },
                },
              }
            : {}),
        };
        if (Object.keys(patch).length > 0) {
          observed = yield* azure("virtualMachineScaleSets.update", () =>
            client.virtualMachineScaleSets.update(resourceGroup, name, patch),
          ).pipe(retryBusy);
        }
      }
      return toAttrs(resourceGroup, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* computeClient;
      // Instances, their NICs and OS disks go with the scale set (deleteOption "Delete").
      yield* ignoreNotFound(
        azure("virtualMachineScaleSets.delete", () =>
          client.virtualMachineScaleSets.delete(output.resourceGroup, output.name),
        ),
      ).pipe(retryBusy);
    }),
  });
