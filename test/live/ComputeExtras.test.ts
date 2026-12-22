/**
 * Live: a small VM in an availability set with an attached 4 GiB Standard
 * HDD data disk, and a one-instance Flexible scale set. Bills by the hour
 * (two Standard_B2ats_v2 instances, about $0.02/hour together): the test
 * runs a few minutes and destroys everything.
 *
 *   AZURE_TOKEN_CREDENTIALS=AzureCliCredential ALCHEMY_AZURE_LIVE=1 \
 *   AZURE_SUBSCRIPTION_ID=... AZURE_LOCATION=eastus2 \
 *   bun test test/live/ComputeExtras.test.ts --timeout 3600000
 */
import { expect } from "bun:test";
import * as Effect from "effect/Effect";
import { generateKeyPairSync } from "node:crypto";
import * as Azure from "../../src/index.ts";
import { enabled, lifecycle, test } from "../support/Live.ts";

// Generated once per run: a new key on each deploy would (correctly) replace the VM.
const sshPublicKey = (() => {
  const { publicKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const str = (b: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(b.length);
    return Buffer.concat([len, b]);
  };
  return `ssh-ed25519 ${Buffer.concat([str(Buffer.from("ssh-ed25519")), str(raw)]).toString("base64")} alchemy-live-test`;
})();

test.provider.skipIf(!enabled)("compute: availability set, data disk, flexible scale set", (stack) =>
  lifecycle(
    stack,
    Effect.gen(function* () {
      const group = yield* Azure.Resources.ResourceGroup("rg");
      const resourceGroup = group.resourceGroupName;
      const vnet = yield* Azure.Network.VirtualNetwork("vnet", { resourceGroup, addressPrefixes: ["10.60.0.0/16"] });
      const subnet = yield* Azure.Network.Subnet("vms", {
        resourceGroup,
        virtualNetwork: vnet.name,
        addressPrefix: "10.60.1.0/24",
      });
      const identity = yield* Azure.ManagedIdentity.UserAssignedIdentity("instances", { resourceGroup });
      const set = yield* Azure.Compute.AvailabilitySet("set", { resourceGroup });
      const disk = yield* Azure.Compute.ManagedDisk("data", { resourceGroup, diskSizeGB: 4, sku: "Standard_LRS" });
      const vm = yield* Azure.Compute.VirtualMachine("vm", {
        resourceGroup,
        subnetId: subnet.subnetId,
        sshPublicKey,
        availabilitySetId: set.availabilitySetId,
        dataDisks: [{ diskId: disk.diskId, lun: 0 }],
      });
      const scaleSet = yield* Azure.Compute.VirtualMachineScaleSet("scale", {
        resourceGroup,
        subnetId: subnet.subnetId,
        capacity: 1,
        sshPublicKey,
        userAssignedIdentityIds: [identity.identityId],
      });
      return {
        resourceGroup,
        diskSize: disk.diskSizeGB,
        vmIp: vm.privateIpAddress,
        capacity: scaleSet.capacity,
          uniqueId: scaleSet.uniqueId,
      };
    }),
    (out) => {
      expect(out.diskSize).toBe(4);
      expect(out.vmIp).toMatch(/^10\.60\.1\./);
      expect(out.capacity).toBe(1);
      expect(out.uniqueId).toMatch(/^[0-9a-f-]{36}$/);
    },
  ),
);
