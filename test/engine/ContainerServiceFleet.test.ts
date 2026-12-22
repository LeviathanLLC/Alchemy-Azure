/**
 * Fleet Manager lifecycle (fleet, members, update strategy, auto-upgrade
 * profile, managed namespace) through the real Alchemy engine and the
 * official `@azure/arm-containerservicefleet` client, against the in-memory
 * fake ARM.
 */
import * as Test from "@alchemy.run/test/Bun";
import { afterAll, expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Azure from "../../src/index.ts";
import { startFakeArm } from "../support/FakeArm.ts";

const arm = startFakeArm({
  enrich: (path, body) => {
    if (/microsoft\.containerservice\/fleets\/[^/]+$/.test(path.toLowerCase())) {
      const hub = body.properties?.hubProfile;
      if (hub) {
        hub.fqdn = `${hub.dnsPrefix ?? body.name}-hub.eastus.azmk8s.io`;
        hub.kubernetesVersion = "1.33.2";
      }
      if (body.identity?.type?.includes("SystemAssigned")) body.identity.principalId ??= "33333333-3333-4333-8333-333333333333";
    }
  },
  handle: ({ method, path }) =>
    method === "POST" && path.toLowerCase().endsWith("/listclusterusercredential")
      ? Response.json({ kubeconfigs: [{ name: "clusterUser", value: Buffer.from("kind: Config\n").toString("base64") }] })
      : undefined,
});
afterAll(() => arm.stop());

const { test } = Test.make({
  providers: Azure.providers().pipe(
    Layer.provide(
      Azure.fromCredential(arm.credential, { subscriptionId: arm.subscriptionId, resourceManagerEndpoint: arm.url }),
    ),
  ),
});

interface Shape {
  hub: boolean;
  group: string;
  wait: number;
  channel: "Stable" | "Rapid";
  quota: string;
  fleetTag: string;
}

const program = (o: Shape) =>
  Effect.gen(function* () {
    const group = yield* Azure.Resources.ResourceGroup("rg");
    const resourceGroup = group.resourceGroupName;
    const cluster = yield* Azure.ContainerService.ManagedCluster("aks", { resourceGroup });
    const fleet = yield* Azure.ContainerServiceFleet.Fleet("fleet", {
      resourceGroup,
      ...(o.hub ? { hubProfile: { dnsPrefix: "hub" } } : {}),
      identity: { systemAssigned: true },
      tags: { env: o.fleetTag },
    });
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
        { name: "rest", groups: [{ name: "prod", maxConcurrency: "25%" }], beforeGates: [{ type: "Approval", displayName: "Ship" }] },
      ],
    });
    const profile = yield* Azure.ContainerServiceFleet.AutoUpgradeProfile("auto", {
      resourceGroup,
      fleet: fleet.fleetName,
      channel: o.channel,
      updateStrategyId: strategy.strategyId,
      nodeImageSelection: "Consistent",
    });
    const ns = yield* Azure.ContainerServiceFleet.ManagedNamespace("team", {
      resourceGroup,
      fleet: fleet.fleetName,
      name: "team-a",
      labels: { team: "a" },
      defaultResourceQuota: { cpuRequest: o.quota },
      defaultNetworkPolicy: { ingress: "AllowSameNamespace", egress: "AllowAll" },
    });
    return {
      fleetId: fleet.fleetId,
      hubFqdn: fleet.hubFqdn,
      principalId: fleet.principalId,
      memberId: member.memberId,
      strategyId: strategy.strategyId,
      profileId: profile.profileId,
      namespaceId: ns.namespaceId,
    };
  });

const get = (id: string) => arm.resources.get(id.toLowerCase());
const writes = () => arm.writes.filter((w) => !w.toLowerCase().includes("listclusterusercredential"));

test.provider(
  "fleet, member, update strategy, auto-upgrade profile and managed namespace lifecycle",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      // Create.
      const v1: Shape = { hub: true, group: "canary", wait: 3600, channel: "Stable", quota: "2", fleetTag: "a" };
      const out = yield* stack.deploy(program(v1));
      const fleet = get(out.fleetId);
      expect(fleet.properties.hubProfile.dnsPrefix).toBe("hub");
      expect(fleet.identity.type).toBe("SystemAssigned");
      expect(out.hubFqdn).toContain("azmk8s.io");
      expect(out.principalId).toBeDefined();
      const member = get(out.memberId);
      expect(member.properties.clusterResourceId.toLowerCase()).toContain("/managedclusters/");
      expect(member.properties).toMatchObject({ group: "canary", labels: { ring: "canary" } });
      const strategy = get(out.strategyId);
      expect(strategy.properties.strategy.stages[0]).toMatchObject({
        name: "first",
        groups: [{ name: "canary" }],
        afterStageWaitInSeconds: 3600,
      });
      expect(strategy.properties.strategy.stages[1].beforeGates).toEqual([{ type: "Approval", displayName: "Ship" }]);
      const profile = get(out.profileId);
      expect(profile.properties).toMatchObject({
        channel: "Stable",
        nodeImageSelection: { type: "Consistent" },
        disabled: false,
      });
      expect(profile.properties.updateStrategyId.toLowerCase()).toBe(out.strategyId.toLowerCase());
      const ns = get(out.namespaceId);
      expect(ns.properties.managedNamespaceProperties.defaultResourceQuota).toEqual({ cpuRequest: "2" });
      expect(ns.properties.adoptionPolicy).toBe("Never");

      // Unchanged redeploy: no writes.
      arm.writes.length = 0;
      yield* stack.deploy(program(v1), { force: true });
      expect(writes()).toEqual([]);

      // Update in place: fleet tags, member group, stage wait, channel, quota.
      arm.writes.length = 0;
      const v2: Shape = { ...v1, group: "ring0", wait: 600, channel: "Rapid", quota: "4", fleetTag: "b" };
      const out2 = yield* stack.deploy(program(v2));
      expect(out2.fleetId).toBe(out.fleetId);
      expect(out2.memberId).toBe(out.memberId);
      expect(writes().filter((w) => w.startsWith("DELETE"))).toEqual([]);
      expect(get(out.fleetId).tags.env).toBe("b");
      expect(get(out.memberId).properties.group).toBe("ring0");
      expect(get(out.strategyId).properties.strategy.stages[0].afterStageWaitInSeconds).toBe(600);
      expect(get(out.profileId).properties.channel).toBe("Rapid");
      expect(get(out.namespaceId).properties.managedNamespaceProperties.defaultResourceQuota.cpuRequest).toBe("4");

      // Settles.
      arm.writes.length = 0;
      yield* stack.deploy(program(v2), { force: true });
      expect(writes()).toEqual([]);

      // Dropping the hub replaces the fleet (and its children with it).
      const v3: Shape = { ...v2, hub: false };
      const out3 = yield* stack.deploy(program(v3));
      expect(out3.fleetId).not.toBe(out.fleetId);
      expect(get(out.fleetId)).toBeUndefined();
      expect(get(out3.fleetId).properties.hubProfile).toBeUndefined();
      expect(get(out3.memberId).properties.group).toBe("ring0");

      yield* stack.destroy();
      expect([...arm.resources.keys()]).toEqual([]);
    }),
  { timeout: 120_000 },
);
