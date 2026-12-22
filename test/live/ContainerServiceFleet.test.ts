/**
 * Live: a hubless Kubernetes Fleet Manager fleet (free) with one minimal AKS
 * cluster (one Standard_B2s node, Free tier: cents per run) as a member,
 * a staged update strategy and an auto-upgrade profile. Checks create,
 * an idle forced redeploy with zero writes, an in-place update (member
 * group and labels, strategy, profile channel), zero writes again, then
 * destroy. Fleet managed namespaces need a hub fleet (a billed hub cluster)
 * and are covered offline only.
 *
 *   AZURE_TOKEN_CREDENTIALS=AzureCliCredential ALCHEMY_AZURE_LIVE=1 \
 *   AZURE_SUBSCRIPTION_ID=... AZURE_LOCATION=eastus2 \
 *   bun test test/live/ContainerServiceFleet.test.ts --timeout 9000000
 */
import { expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Azure from "../../src/index.ts";
import { enabled, groupExists, writes, test } from "../support/Live.ts";


const program = (o: { group: string; wait: number; channel: "Stable" | "Rapid" }) =>
  Effect.gen(function* () {
    const group = yield* Azure.Resources.ResourceGroup("rg");
    const resourceGroup = group.resourceGroupName;
    const cluster = yield* Azure.ContainerService.ManagedCluster("aks", {
      resourceGroup,
      systemPool: { vmSize: "Standard_B2s", count: 1 },
      // The fleet upgrades it.
      autoUpgrade: { channel: "none" },
    });
    const fleet = yield* Azure.ContainerServiceFleet.Fleet("fleet", { resourceGroup, tags: { purpose: "live-test" } });
    const member = yield* Azure.ContainerServiceFleet.FleetMember("member", {
      resourceGroup,
      fleet: fleet.fleetName,
      clusterId: cluster.clusterId,
      group: o.group,
      labels: { ring: o.group },
    });
    const strategy = yield* Azure.ContainerServiceFleet.UpdateStrategy("staged", {
      resourceGroup,
      fleet: fleet.fleetName,
      stages: [
        { name: "first", groups: [{ name: o.group }], afterStageWaitInSeconds: o.wait },
        {
          name: "rest",
          groups: [{ name: "prod", maxConcurrency: "25%" }],
          beforeGates: [{ type: "Approval", displayName: "Ship" }],
        },
      ],
    });
    const profile = yield* Azure.ContainerServiceFleet.AutoUpgradeProfile("auto", {
      resourceGroup,
      fleet: fleet.fleetName,
      channel: o.channel,
      updateStrategyId: strategy.strategyId,
      nodeImageSelection: "Consistent",
    });
    return {
      resourceGroup,
      fleetId: fleet.fleetId,
      memberGroup: member.group,
      memberCluster: member.clusterId,
      clusterId: cluster.clusterId,
      strategyId: strategy.strategyId,
      profileId: profile.profileId,
    };
  });

test.provider.skipIf(!enabled)(
  "fleet: hubless fleet, AKS member, update strategy, auto-upgrade profile",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const v1 = { group: "canary", wait: 3600, channel: "Stable" as const };
      const out = yield* stack.deploy(program(v1));
      expect(out.fleetId).toContain("/fleets/");
      expect(out.memberGroup).toBe("canary");
      expect(out.memberCluster.toLowerCase()).toBe(out.clusterId.toLowerCase());
      expect(out.profileId).toContain("/autoUpgradeProfiles/");

      writes.length = 0;
      yield* stack.deploy(program(v1), { force: true });
      expect(writes).toEqual([]);

      // In place: member group and labels, stage wait, profile channel.
      const v2 = { group: "ring0", wait: 600, channel: "Rapid" as const };
      writes.length = 0;
      const out2 = yield* stack.deploy(program(v2));
      expect(out2.fleetId).toBe(out.fleetId);
      expect(out2.memberGroup).toBe("ring0");
      expect(writes.filter((w) => w.startsWith("DELETE"))).toEqual([]);

      writes.length = 0;
      yield* stack.deploy(program(v2), { force: true });
      expect(writes).toEqual([]);

      yield* stack.destroy();
      expect(yield* groupExists(out.resourceGroup)).toBe(false);
    }).pipe(Effect.onError(() => stack.destroy().pipe(Effect.ignore))),
);
