/**
 * Flex Consumption plan + Function App through the real Alchemy engine and
 * Azure SDK, against the in-memory fake ARM (see test/support/FakeArm.ts).
 */
import * as Test from "@alchemy.run/test/Bun";
import * as Output from "alchemy/Output";
import { afterAll, expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Azure from "../../src/index.ts";
import { startFakeArm } from "../support/FakeArm.ts";

const arm = startFakeArm();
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

const stackFor = (opts: { version: string; setting: string }) =>
  Effect.gen(function* () {
    const group = yield* Azure.Resources.ResourceGroup("rg");
    const resourceGroup = group.resourceGroupName;
    const account = yield* Azure.Storage.StorageAccount("fnstore", { resourceGroup, allowSharedKeyAccess: false });
    const packages = yield* Azure.Storage.BlobContainer("packages", {
      resourceGroup,
      storageAccount: account.storageAccountName,
    });
    const identity = yield* Azure.ManagedIdentity.UserAssignedIdentity("fn", { resourceGroup });
    const plan = yield* Azure.Functions.FlexConsumptionPlan("plan", { resourceGroup });
    const app = yield* Azure.Functions.FunctionApp("api", {
      resourceGroup,
      serverFarmId: plan.appServicePlanId,
      runtime: { name: "node", version: opts.version },
      storage: {
        accountName: account.storageAccountName,
        deploymentContainerUrl: Output.interpolate`${account.primaryEndpoints.blob}${packages.containerName}`,
        identity: { userAssignedIdentityId: identity.identityId, clientId: identity.clientId },
      },
      appSettings: { SETTING: opts.setting, SECRET: Redacted.make("s3cret") },
    });
    return {
      url: app.url,
      appId: app.functionAppId,
      planId: plan.appServicePlanId,
      account: account.storageAccountName,
      identityId: identity.identityId,
      clientId: identity.clientId,
    };
  });

const find = (fragment: string) =>
  [...arm.resources.entries()].find(([k]) => k.includes(fragment.toLowerCase()))?.[1];

test.provider(
  "deploy, redeploy, update and destroy a Flex Consumption function app",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      const out = yield* stack.deploy(stackFor({ version: "20", setting: "one" }));
      expect(out.url).toMatch(/^https:\/\/.+\.azurewebsites\.net$/);

      const plan = arm.resources.get(out.planId.toLowerCase());
      expect(plan.sku).toEqual({ name: "FC1", tier: "FlexConsumption" });
      expect(plan.kind).toBe("functionapp");

      const site = arm.resources.get(out.appId.toLowerCase());
      expect(site.kind).toBe("functionapp,linux");
      const config = site.properties.functionAppConfig;
      expect(config.runtime).toEqual({ name: "node", version: "20" });
      expect(config.deployment.storage.type).toBe("blobContainer");
      expect(config.deployment.storage.value).toMatch(new RegExp(`^https://${out.account}\\.blob\\.core\\.windows\\.net/[a-z0-9-]+$`));
      expect(config.deployment.storage.authentication).toEqual({
        type: "UserAssignedIdentity",
        userAssignedIdentityResourceId: out.identityId,
      });
      expect(site.identity.type).toBe("UserAssigned");
      expect(Object.keys(site.identity.userAssignedIdentities)).toEqual([out.identityId]);

      const settings = find(`/sites/${site.name}/config/appsettings`);
      expect(settings.properties).toEqual({
        AzureWebJobsStorage__accountName: out.account,
        AzureWebJobsStorage__credential: "managedidentity",
        AzureWebJobsStorage__clientId: out.clientId,
        SETTING: "one",
        SECRET: "s3cret",
      });

      // Identical redeploy: no writes.
      let mark = arm.writes.length;
      yield* stack.deploy(stackFor({ version: "20", setting: "one" }), { force: true });
      expect(arm.writes.slice(mark)).toEqual([]);

      // Update the runtime version and a setting in place.
      mark = arm.writes.length;
      const updated = yield* stack.deploy(stackFor({ version: "22", setting: "two" }));
      expect(updated.appId).toBe(out.appId);
      const writes = arm.writes.slice(mark);
      expect(writes.filter((w) => w.startsWith("DELETE"))).toEqual([]);
      expect(writes.some((w) => /PUT .*\/sites\/[^/]+$/i.test(w))).toBe(true);
      expect(writes.some((w) => /PUT .*config\/appsettings$/i.test(w))).toBe(true);
      expect(arm.resources.get(out.appId.toLowerCase()).properties.functionAppConfig.runtime.version).toBe("22");
      expect(find(`/sites/${site.name}/config/appsettings`).properties.SETTING).toBe("two");

      yield* stack.destroy();
      expect([...arm.resources.keys()].filter((k) => !k.endsWith("/config/appsettings"))).toEqual([]);
    }),
  { timeout: 120_000 },
);
