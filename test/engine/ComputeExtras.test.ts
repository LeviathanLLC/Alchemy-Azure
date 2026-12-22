/**
 * Managed disks, availability sets, VM data disks and Flexible scale sets
 * through the real Alchemy engine against the in-memory fake ARM.
 */
import * as Test from "@alchemy.run/test/Bun";
import { afterAll, expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Azure from "../../src/index.ts";
import { startFakeArm } from "../support/FakeArm.ts";

const arm = startFakeArm({
  enrich: (path, body) => {
    const lower = path.toLowerCase();
    const props = body.properties;
    if (/microsoft\.compute\/virtualmachines\/[^/]+$/.test(lower)) {
      props.vmId ??= crypto.randomUUID();
      if (props.osProfile) delete props.osProfile.customData;
      if (String(body.identity?.type ?? "").includes("SystemAssigned")) body.identity.principalId ??= crypto.randomUUID();
    } else if (/microsoft\.compute\/virtualmachinescalesets\/[^/]+$/.test(lower)) {
      props.uniqueId ??= crypto.randomUUID();
      if (props.virtualMachineProfile?.osProfile) delete props.virtualMachineProfile.osProfile.customData;
      if (String(body.identity?.type ?? "").includes("SystemAssigned")) body.identity.principalId ??= crypto.randomUUID();
    } else if (/microsoft\.network\/networkinterfaces\/[^/]+$/.test(lower)) {
      for (const ip of props.ipConfigurations ?? []) ip.properties.privateIPAddress ??= "10.0.1.4";
    }
  },
});
afterAll(() => arm.stop());

const { test } = Test.make({
  providers: Azure.providers().pipe(
    Layer.provide(
      Azure.fromCredential(arm.credential, {
        subscriptionId: arm.subscriptionId,
        resourceManagerEndpoint: arm.url,
        location: "eastus",
      }),
    ),
  ),
});

const sshPublicKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleKeyForTestsOnly test";

const program = (o: { diskSize: number; caching: "None" | "ReadOnly"; capacity: number; tier: string }) =>
  Effect.gen(function* () {
    const group = yield* Azure.Resources.ResourceGroup("rg");
    const resourceGroup = group.resourceGroupName;
    const vnet = yield* Azure.Network.VirtualNetwork("vnet", { resourceGroup, addressPrefixes: ["10.0.0.0/16"] });
    const subnet = yield* Azure.Network.Subnet("vms", { resourceGroup, virtualNetwork: vnet.name, addressPrefix: "10.0.1.0/24" });
    const asg = yield* Azure.Network.ApplicationSecurityGroup("web-asg", { resourceGroup });

    const identity = yield* Azure.ManagedIdentity.UserAssignedIdentity("instances", { resourceGroup });
    const set = yield* Azure.Compute.AvailabilitySet("set", { resourceGroup, tags: { tier: o.tier } });
    const disk = yield* Azure.Compute.ManagedDisk("data", { resourceGroup, diskSizeGB: o.diskSize });
    const vm = yield* Azure.Compute.VirtualMachine("vm", {
      resourceGroup,
      subnetId: subnet.subnetId,
      sshPublicKey,
      availabilitySetId: set.availabilitySetId,
      dataDisks: [{ diskId: disk.diskId, lun: 0, caching: o.caching }],
    });
    const scaleSet = yield* Azure.Compute.VirtualMachineScaleSet("web", {
      resourceGroup,
      subnetId: subnet.subnetId,
      capacity: o.capacity,
      sshPublicKey,
      customData: "#cloud-config\n",
      applicationSecurityGroupIds: [asg.applicationSecurityGroupId],
      userAssignedIdentityIds: [identity.identityId],
      tags: { tier: o.tier },
    });
    return {
      diskId: disk.diskId,
      diskSize: disk.diskSizeGB,
      vmId: vm.vmId,
      scaleSetId: scaleSet.scaleSetId,
      capacity: scaleSet.capacity,
    };
  });

test.provider(
  "managed disks, availability sets, VM data disks and scale sets",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const find = (fragment: string) =>
        [...arm.resources.entries()].filter(([k]) => k.includes(fragment)).map(([, v]) => v);

      const v1 = { diskSize: 4, caching: "None" as const, capacity: 1, tier: "a" };
      const out = yield* stack.deploy(program(v1));
      expect(out.diskSize).toBe(4);
      expect(out.capacity).toBe(1);
      const vm = find("/virtualmachines/")[0];
      expect(vm.properties.availabilitySet.id.toLowerCase()).toContain("/availabilitysets/");
      expect(vm.properties.storageProfile.dataDisks).toEqual([
        { lun: 0, createOption: "Attach", caching: "None", deleteOption: "Detach", managedDisk: { id: out.diskId } },
      ]);
      const vmss = find("/virtualmachinescalesets/")[0];
      expect(vmss.properties.orchestrationMode).toBe("Flexible");
      expect(vmss.properties.virtualMachineProfile.networkProfile.networkApiVersion).toBe("2020-11-01");

      let mark = arm.writes.length;
      yield* stack.deploy(program(v1), { force: true });
      expect(arm.writes.slice(mark)).toEqual([]);

      // Grow the disk, change caching, scale out and retag: all in place.
      mark = arm.writes.length;
      const v2 = { diskSize: 8, caching: "ReadOnly" as const, capacity: 2, tier: "b" };
      const updated = yield* stack.deploy(program(v2));
      expect(arm.writes.slice(mark).filter((w) => w.startsWith("DELETE"))).toEqual([]);
      expect(updated.diskId).toBe(out.diskId);
      expect(updated.diskSize).toBe(8);
      expect(updated.capacity).toBe(2);
      expect(updated.vmId).toBe(out.vmId);
      expect(find("/virtualmachines/")[0].properties.storageProfile.dataDisks[0].caching).toBe("ReadOnly");

      mark = arm.writes.length;
      yield* stack.deploy(program(v2), { force: true });
      expect(arm.writes.slice(mark)).toEqual([]);

      // Shrinking replaces the disk; the VM attaches the new one in place.
      const shrunk = yield* stack.deploy(program({ ...v2, diskSize: 4 }));
      expect(shrunk.diskId).not.toBe(out.diskId);
      expect(shrunk.vmId).toBe(out.vmId);
      expect(find("/disks/")).toHaveLength(1);
      expect(find("/virtualmachines/")[0].properties.storageProfile.dataDisks[0].managedDisk.id).toBe(shrunk.diskId);

      yield* stack.destroy();
      expect([...arm.resources.keys()]).toEqual([]);
    }),
  { timeout: 120_000 },
);
