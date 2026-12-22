import type { DataDisk, VirtualMachine as SdkVirtualMachine } from "@azure/arm-compute";
import type { NetworkInterface } from "@azure/arm-network";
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
  resourceGroupOf,
  nameOf,
  retryWhile,
  tagsDiffer,
  userTags,
} from "../Arm.ts";
import { armDiff } from "../internal/Diff.ts";
import { listOwned } from "../internal/List.ts";
import { networkClient } from "../Network/Client.ts";
import type { Providers } from "../Providers.ts";
import { computeClient } from "./Client.ts";
import {
  DEFAULT_SIZE,
  type ManagedIdentityProps,
  type VirtualMachineImage,
  identityFor,
  identityMatches,
  imageReference,
  linuxOsProfile,
  base64,
  sortedIds,
} from "./internal/Shared.ts";

export type { VirtualMachineImage } from "./internal/Shared.ts";

export interface VirtualMachineDataDisk {
  /** ARM ID of the managed disk (`Azure.Compute.ManagedDisk`'s `diskId`). */
  diskId: string;
  /** Logical unit number, unique per VM (0-63). */
  lun: number;
  /** Host caching. @default "None" */
  caching?: "None" | "ReadOnly" | "ReadWrite";
}

export interface VirtualMachineProps {
  /** Resource group to create the VM (and its network interface) in. Changing it replaces the VM. */
  resourceGroup: string;
  /**
   * Name of the VM, also its host name: 1-64 letters, digits and hyphens.
   * Generated when omitted. Changing it replaces the VM.
   */
  name?: string;
  /**
   * Location of the VM. Changing it replaces the VM.
   * @default the resource group's location
   */
  location?: string;
  /**
   * VM size. Changing it resizes the VM in place (Azure restarts it).
   * @default "Standard_B2ats_v2"
   */
  size?: string;
  /**
   * ARM ID of the subnet the VM's network interface joins. Changing it replaces the VM.
   */
  subnetId: string;
  /**
   * Linux marketplace image. Changing it replaces the VM.
   * @default Ubuntu Server 24.04 LTS (`Canonical:ubuntu-24_04-lts:server:latest`)
   */
  image?: VirtualMachineImage;
  /** Admin user name. Changing it replaces the VM. @default "azureuser" */
  adminUsername?: string;
  /**
   * SSH public key (`ssh-ed25519 ...` / `ssh-rsa ...`) for the admin user.
   * Password login is disabled when only a key is given. Changing it replaces the VM.
   */
  sshPublicKey?: string;
  /**
   * Admin password. Set only when the VM is created: change it inside the VM
   * afterwards. Give `sshPublicKey`, `adminPassword` or both.
   */
  adminPassword?: Redacted.Redacted<string>;
  /**
   * cloud-init / custom data, as plain text (Alchemy base64-encodes it).
   * Runs on first boot only. Changing it replaces the VM.
   */
  customData?: string;
  /**
   * User data, as plain text: readable from inside the VM through the
   * instance metadata service, and updatable in place.
   */
  userData?: string;
  /** ARM ID of a public IP address (`Azure.Network.PublicIPAddress`) for the network interface. */
  publicIpAddressId?: string;
  /** ARM ID of a network security group for the network interface. */
  networkSecurityGroupId?: string;
  /** Forward traffic not addressed to the VM (routers, gateways, NAT). @default false */
  enableIpForwarding?: boolean;
  /** ARM IDs of load balancer backend pools (`Azure.Network.LoadBalancer`'s `backendPoolIds`) the VM joins. */
  loadBalancerBackendPoolIds?: string[];
  /** ARM IDs of application security groups the VM's network interface belongs to. */
  applicationSecurityGroupIds?: string[];
  /** Accelerated networking (needs a size that supports it). Changing it replaces the VM. @default false */
  enableAcceleratedNetworking?: boolean;
  /** OS disk type. Changing it replaces the VM. @default "StandardSSD_LRS" */
  osDiskType?: "Standard_LRS" | "StandardSSD_LRS" | "Premium_LRS" | "StandardSSD_ZRS" | "Premium_ZRS";
  /** OS disk size in GiB. Changing it replaces the VM. @default the image's size */
  osDiskSizeGB?: number;
  /** Availability zone, e.g. `"1"`. Changing it replaces the VM. */
  zone?: string;
  /**
   * ARM ID of an availability set (`Azure.Compute.AvailabilitySet`) to place
   * the VM in. Can't be combined with `zone`. Changing it replaces the VM.
   */
  availabilitySetId?: string;
  /**
   * Managed data disks to attach. Attached and detached in place; the disks
   * themselves are not deleted with the VM. Omitted: data disks are left as
   * they are.
   */
  dataDisks?: VirtualMachineDataDisk[];
  /**
   * `Spot` runs on spare capacity at a steep discount, and Azure may evict
   * (deallocate) it at any time. Changing it replaces the VM.
   * @default "Regular"
   */
  priority?: "Regular" | "Spot";
  /** Managed identities of the VM. */
  identity?: ManagedIdentityProps;
  /** Boot diagnostics (serial console, screenshots) in Azure-managed storage. @default true */
  bootDiagnostics?: boolean;
  /** User tags, on the VM and its network interface. */
  tags?: Record<string, string>;
}

export interface VirtualMachineAttributes {
  /** Name of the VM. */
  name: string;
  /** ARM ID of the VM. */
  virtualMachineId: string;
  /** Azure's unique ID of the VM (`vmId`), as the VM itself sees it in instance metadata. */
  vmId: string;
  /** Resource group of the VM. */
  resourceGroup: string;
  /** Location of the VM. */
  location: string;
  /** VM size. */
  size: string;
  /** ARM ID of the VM's network interface. */
  networkInterfaceId: string;
  /** Private IP address of the VM. */
  privateIpAddress: string;
  /** Public IP address, when `publicIpAddressId` is set. */
  publicIpAddress: string | undefined;
  /** Object ID of the system-assigned identity, when enabled. */
  principalId: string | undefined;
  /** User tags. */
  tags: Record<string, string>;
}

export interface VirtualMachine extends Resource<
  "Azure.Compute.VirtualMachine",
  VirtualMachineProps,
  VirtualMachineAttributes,
  never,
  Providers
> {}

/**
 * A Linux virtual machine (`Microsoft.Compute/virtualMachines`) with its
 * own network interface and managed OS disk, both deleted with it.
 *
 * ### Creating a Virtual Machine
 * **Example:** Ubuntu VM reachable over SSH
 * ```typescript
 * const ip = yield* Azure.Network.PublicIPAddress("vm-ip", { resourceGroup });
 * const vm = yield* Azure.Compute.VirtualMachine("vm", {
 *   resourceGroup,
 *   subnetId: subnet.subnetId,
 *   publicIpAddressId: ip.publicIpAddressId,
 *   networkSecurityGroupId: nsg.networkSecurityGroupId,
 *   sshPublicKey: process.env.SSH_PUBLIC_KEY!,
 *   customData: "#cloud-config\npackages: [nginx]\n",
 * });
 * ```
 *
 * @resource
 */
export const VirtualMachine = Resource<VirtualMachine>("Azure.Compute.VirtualMachine");

export class MissingCredentials extends Data.TaggedError("Azure.Compute.MissingCredentials")<{
  readonly message: string;
}> {}

const vmName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 64 });
const nicNameFor = (vm: string) => `${vm}-nic`;

const getVm = (resourceGroup: string, name: string) =>
  Effect.flatMap(computeClient, (client) =>
    orUndefinedIfNotFound(
      azure("virtualMachines.get", () => client.virtualMachines.get(resourceGroup, name, { expand: "userData" })),
    ),
  );

const getNic = (resourceGroup: string, name: string) =>
  Effect.flatMap(networkClient, (client) =>
    orUndefinedIfNotFound(
      azure("networkInterfaces.get", () => client.networkInterfaces.get(resourceGroup, name)),
    ),
  );

const publicIpOf = (publicIpId: string | undefined) =>
  publicIpId === undefined
    ? Effect.succeed(undefined)
    : Effect.flatMap(networkClient, (client) =>
        orUndefinedIfNotFound(
          azure("publicIPAddresses.get", () =>
            client.publicIPAddresses.get(resourceGroupOf(publicIpId)!, nameOf(publicIpId)),
          ),
        ),
      ).pipe(Effect.map((ip) => ip?.ipAddress));

/** NIC operations collide with the VM's own: retry while the NIC is busy. */
const retryBusy = retryWhile(hasCode("AnotherOperationInProgress", "RetryableError", "OperationNotAllowed"), {
  times: 12,
  spacing: "10 seconds",
});

/** Data disks attached by this resource: `createOption: "Attach"`, detached (not deleted) with the VM. */
const desiredDataDisks = (disks: VirtualMachineDataDisk[]): DataDisk[] =>
  [...disks]
    .sort((a, b) => a.lun - b.lun)
    .map((d) => ({
      lun: d.lun,
      createOption: "Attach",
      caching: d.caching ?? "None",
      deleteOption: "Detach",
      managedDisk: { id: d.diskId },
    }));

const dataDiskView = (disks: DataDisk[] | undefined) =>
  (disks ?? [])
    .map((d) => `${d.lun}|${(d.managedDisk?.id ?? "").toLowerCase()}|${d.caching ?? "None"}`)
    .sort();

/** The NIC's desired state, compared field by field with what Azure has. */
const nicView = (nic: NetworkInterface) => {
  const ip = nic.ipConfigurations?.[0];
  return {
    subnet: (ip?.subnet?.id ?? "").toLowerCase(),
    publicIp: (ip?.publicIPAddress?.id ?? "").toLowerCase(),
    nsg: (nic.networkSecurityGroup?.id ?? "").toLowerCase(),
    ipForwarding: nic.enableIPForwarding ?? false,
    accelerated: nic.enableAcceleratedNetworking ?? false,
    pools: sortedIds(ip?.loadBalancerBackendAddressPools),
    asgs: sortedIds(ip?.applicationSecurityGroups),
  };
};


const toAttrs = (
  resourceGroup: string,
  name: string,
  vm: SdkVirtualMachine,
  nic: NetworkInterface | undefined,
  publicIpAddress: string | undefined,
): VirtualMachineAttributes => ({
  name,
  virtualMachineId: vm.id!,
  vmId: vm.vmId ?? "",
  resourceGroup,
  location: vm.location,
  size: vm.hardwareProfile?.vmSize ?? "",
  networkInterfaceId: vm.networkProfile?.networkInterfaces?.[0]?.id ?? nic?.id ?? "",
  privateIpAddress: nic?.ipConfigurations?.[0]?.privateIPAddress ?? "",
  publicIpAddress,
  principalId: vm.identity?.principalId,
  tags: userTags(vm.tags),
});

/** Observe a VM with its NIC and public IP. */
const observe = (resourceGroup: string, name: string) =>
  Effect.gen(function* () {
    const vm = yield* getVm(resourceGroup, name);
    if (vm === undefined) return undefined;
    const nicId = vm.networkProfile?.networkInterfaces?.[0]?.id;
    const nic = nicId === undefined ? undefined : yield* getNic(resourceGroupOf(nicId) ?? resourceGroup, nameOf(nicId));
    const publicIp = yield* publicIpOf(nic?.ipConfigurations?.[0]?.publicIPAddress?.id);
    return { vm, nic, attrs: toAttrs(resourceGroup, name, vm, nic, publicIp) };
  });

export const VirtualMachineProvider = () =>
  Provider.succeed(VirtualMachine, {
    stables: ["name", "virtualMachineId", "vmId", "resourceGroup", "location", "networkInterfaceId"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, [
        "subnetId",
        "image",
        "adminUsername",
        "sshPublicKey",
        "customData",
        "enableAcceleratedNetworking",
        "osDiskType",
        "osDiskSizeGB",
        "zone",
        "priority",
        "availabilitySetId",
      ]);
    }),

    list: () =>
      listOwned("Microsoft.Compute/virtualMachines", (r) =>
        observe(r.resourceGroup, r.name).pipe(Effect.map((o) => o?.attrs)),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* vmName(id, olds.name));
      const observed = yield* observe(resourceGroup, name);
      if (observed === undefined) return undefined;
      return (yield* isOwned(id, observed.vm.tags)) ? observed.attrs : Unowned(observed.attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Compute");
      yield* ensureRegistered("Microsoft.Network");
      const compute = yield* computeClient;
      const network = yield* networkClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* vmName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const size = news.size ?? DEFAULT_SIZE;
      const identity = identityFor(news.identity);
      const bootDiagnostics = news.bootDiagnostics ?? true;
      const userData = base64(news.userData);

      // Observe.
      let vm = yield* getVm(resourceGroup, name);
      const location = yield* resolveLocation(resourceGroup, news.location, vm?.location ?? output?.location);
      const nicName = vm?.networkProfile?.networkInterfaces?.[0]?.id
        ? nameOf(vm.networkProfile.networkInterfaces[0].id)
        : nicNameFor(name);
      let nic = yield* getNic(resourceGroup, nicName);

      // Ensure + sync the network interface.
      const desiredNic = {
        subnet: news.subnetId.toLowerCase(),
        publicIp: (news.publicIpAddressId ?? "").toLowerCase(),
        nsg: (news.networkSecurityGroupId ?? "").toLowerCase(),
        ipForwarding: news.enableIpForwarding ?? false,
        accelerated: news.enableAcceleratedNetworking ?? false,
        pools: sortedIds(news.loadBalancerBackendPoolIds),
        asgs: sortedIds(news.applicationSecurityGroupIds),
      };
      if (nic === undefined || JSON.stringify(nicView(nic)) !== JSON.stringify(desiredNic)) {
        nic = yield* azure("networkInterfaces.createOrUpdate", () =>
          network.networkInterfaces.createOrUpdate(resourceGroup, nicName, {
            location,
            tags,
            enableIPForwarding: desiredNic.ipForwarding,
            enableAcceleratedNetworking: desiredNic.accelerated,
            networkSecurityGroup: news.networkSecurityGroupId ? { id: news.networkSecurityGroupId } : undefined,
            ipConfigurations: [
              {
                name: "ipconfig1",
                primary: true,
                privateIPAllocationMethod: "Dynamic",
                subnet: { id: news.subnetId },
                publicIPAddress: news.publicIpAddressId ? { id: news.publicIpAddressId } : undefined,
                loadBalancerBackendAddressPools: (news.loadBalancerBackendPoolIds ?? []).map((id) => ({ id })),
                applicationSecurityGroups: (news.applicationSecurityGroupIds ?? []).map((id) => ({ id })),
              },
            ],
          }),
        ).pipe(retryBusy);
      } else if (tagsDiffer(nic.tags, tags)) {
        nic = yield* azure("networkInterfaces.updateTags", () =>
          network.networkInterfaces.updateTags(resourceGroup, nicName, { tags }),
        ).pipe(retryBusy);
      }

      if (vm === undefined) {
        // Ensure the VM.
        if (news.sshPublicKey === undefined && news.adminPassword === undefined) {
          return yield* new MissingCredentials({
            message: `VirtualMachine '${id}': set sshPublicKey, adminPassword or both`,
          });
        }
        const adminUsername = news.adminUsername ?? "azureuser";
        const spot = news.priority === "Spot";
        vm = yield* azure("virtualMachines.createOrUpdate", () =>
          compute.virtualMachines.createOrUpdate(resourceGroup, name, {
            location,
            tags,
            zones: news.zone ? [news.zone] : undefined,
            availabilitySet: news.availabilitySetId ? { id: news.availabilitySetId } : undefined,
            identity,
            hardwareProfile: { vmSize: size },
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
              ...(news.dataDisks?.length ? { dataDisks: desiredDataDisks(news.dataDisks) } : {}),
            },
            osProfile: linuxOsProfile({
              computerName: name,
              adminUsername,
              adminPassword: news.adminPassword ? Redacted.value(news.adminPassword) : undefined,
              sshPublicKey: news.sshPublicKey,
              customData: news.customData,
            }),
            networkProfile: { networkInterfaces: [{ id: nic.id, primary: true, deleteOption: "Delete" }] },
            diagnosticsProfile: { bootDiagnostics: { enabled: bootDiagnostics } },
            userData,
          }),
        );
      } else {
        // Sync what can change in place.
        const patch = {
          ...(vm.hardwareProfile?.vmSize?.toLowerCase() !== size.toLowerCase() ? { hardwareProfile: { vmSize: size } } : {}),
          ...(tagsDiffer(vm.tags, tags) ? { tags } : {}),
          ...(!identityMatches(vm.identity, identity) ? { identity } : {}),
          ...((vm.userData || undefined) !== userData ? { userData: userData ?? "" } : {}),
          ...((vm.diagnosticsProfile?.bootDiagnostics?.enabled ?? false) !== bootDiagnostics
            ? { diagnosticsProfile: { bootDiagnostics: { enabled: bootDiagnostics } } }
            : {}),
          ...(news.dataDisks !== undefined &&
          JSON.stringify(dataDiskView(vm.storageProfile?.dataDisks)) !==
            JSON.stringify(dataDiskView(desiredDataDisks(news.dataDisks)))
            ? { storageProfile: { dataDisks: desiredDataDisks(news.dataDisks) } }
            : {}),
        };
        if (Object.keys(patch).length > 0) {
          vm = yield* azure("virtualMachines.update", () => compute.virtualMachines.update(resourceGroup, name, patch));
        }
      }

      return toAttrs(resourceGroup, name, vm, nic, yield* publicIpOf(news.publicIpAddressId));
    }),

    delete: Effect.fn(function* ({ output }) {
      const compute = yield* computeClient;
      const network = yield* networkClient;
      // The OS disk and NIC were attached with deleteOption "Delete": they go with the VM.
      yield* ignoreNotFound(
        azure("virtualMachines.delete", () => compute.virtualMachines.delete(output.resourceGroup, output.name)),
      );
      // A NIC created before a failed VM create was never attached: delete it here.
      if (output.networkInterfaceId) {
        yield* ignoreNotFound(
          azure("networkInterfaces.delete", () =>
            network.networkInterfaces.delete(
              resourceGroupOf(output.networkInterfaceId) ?? output.resourceGroup,
              nameOf(output.networkInterfaceId),
            ),
          ),
        ).pipe(retryWhile(hasCode("NicReservedForAnotherVm", "AnotherOperationInProgress"), { times: 24, spacing: "10 seconds" }));
      }
    }),
  });
