/**
 * `alchemy unsafe nuke` drives every provider's `list()` and then `delete()`
 * with no stack state. Against the fake ARM: deploy a stack, plant resources
 * Alchemy doesn't own, and check that the real engine's Nuke lists and
 * deletes only what carries Alchemy's ownership tags.
 */
import * as Test from "@alchemy.run/test/Bun";
import * as Nuke from "alchemy/Nuke";
import { afterAll, expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Azure from "../../src/index.ts";
import { startFakeArm } from "../support/FakeArm.ts";

const arm = startFakeArm();
afterAll(() => arm.stop());

const providers = Azure.providers().pipe(
  Layer.provide(
    Azure.fromCredential(arm.credential, {
      subscriptionId: arm.subscriptionId,
      resourceManagerEndpoint: arm.url,
      location: "eastus",
    }),
  ),
);

const { test } = Test.make({ providers });

const sub = `/subscriptions/${arm.subscriptionId}`;

/** Put a resource straight into the fake, as if someone created it outside Alchemy. */
const plant = (path: string, body: Record<string, unknown>) =>
  arm.resources.set(path.toLowerCase(), {
    id: path,
    name: path.split("/").at(-1),
    location: "eastus",
    ...body,
  });

test.provider(
  "nuke lists and deletes only Alchemy-owned resources",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      // Someone else's group, holding an Alchemy-deployed account (owned
      // resource in an unowned group) and a storage account of their own.
      const foreignGroup = `${sub}/resourceGroups/their-group`;
      plant(foreignGroup, { tags: { team: "data" } });
      const theirAccount = `${foreignGroup}/providers/Microsoft.Storage/storageAccounts/theiraccount`;
      plant(theirAccount, { kind: "StorageV2", sku: { name: "Standard_LRS" }, tags: {}, properties: {} });

      const out = yield* stack.deploy(
        Effect.gen(function* () {
          const group = yield* Azure.Resources.ResourceGroup("rg");
          const resourceGroup = group.resourceGroupName;
          const vnet = yield* Azure.Network.VirtualNetwork("vnet", {
            resourceGroup,
            addressPrefixes: ["10.0.0.0/16"],
          });
          yield* Azure.Network.Subnet("apps", {
            resourceGroup,
            virtualNetwork: vnet.name,
            addressPrefix: "10.0.1.0/24",
          });
          const zone = yield* Azure.Network.PrivateDnsZone("zone", {
            resourceGroup,
            name: "privatelink.blob.core.windows.net",
          });
          yield* Azure.Network.PrivateDnsZoneLink("link", {
            resourceGroup,
            zone: zone.name,
            virtualNetworkId: vnet.virtualNetworkId,
          });
          const plan = yield* Azure.Web.AppServicePlan("plan", { resourceGroup });
          yield* Azure.Web.WebApp("site", { resourceGroup, serverFarmId: plan.appServicePlanId });
          const flex = yield* Azure.Functions.FlexConsumptionPlan("flex", { resourceGroup });
          const inForeign = yield* Azure.Storage.StorageAccount("stray", { resourceGroup: "their-group" });
          return { group: group.resourceGroupName, flex: flex.name, stray: inForeign.storageAccountName };
        }),
      );

      const listed = yield* Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(providers);
          const scan = yield* Nuke.list({ context, mode: "live" });
          return { context, scan };
        }),
      );
      expect(listed.scan.failures).toEqual([]);
      const byType = (type: string) =>
        listed.scan.resources.filter((r) => r.providerId === type).map((r) => r.attributes.name);

      // Owned resources are listed, each type once with its own kind.
      expect(byType("Azure.Resources.ResourceGroup")).toEqual([out.group]);
      expect(byType("Azure.Network.VirtualNetwork")).toHaveLength(1);
      expect(byType("Azure.Network.PrivateDnsZone")).toEqual(["privatelink.blob.core.windows.net"]);
      expect(byType("Azure.Network.PrivateDnsZoneLink")).toHaveLength(1);
      expect(byType("Azure.Web.AppServicePlan")).toHaveLength(1);
      expect(byType("Azure.Functions.FlexConsumptionPlan")).toEqual([out.flex]);
      expect(byType("Azure.Web.WebApp")).toHaveLength(1);
      expect(byType("Azure.Functions.FunctionApp")).toEqual([]);
      expect(byType("Azure.Storage.StorageAccount")).toEqual([out.stray]);
      // Untagged children go with their parent.
      expect(byType("Azure.Network.Subnet")).toEqual([]);
      // Nothing of theirs.
      const names = listed.scan.resources.map((r) => r.attributes.name);
      expect(names).not.toContain("their-group");
      expect(names).not.toContain("theiraccount");

      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(providers);
          const scan = yield* Nuke.list({ context, mode: "live" });
          return yield* Nuke.destroy({
            targets: scan.resources,
            context,
            strategy: { type: "coordinated" },
          });
        }),
      );
      expect(result.failed).toEqual([]);
      expect(result.held).toEqual([]);

      // Only their group and their account are left.
      expect([...arm.resources.keys()].sort()).toEqual(
        [foreignGroup.toLowerCase(), theirAccount.toLowerCase()].sort(),
      );
      arm.resources.clear();
    }),
  { timeout: 120_000 },
);
