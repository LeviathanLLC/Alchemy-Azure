/**
 * Drives the real Alchemy engine through deploy → no-op redeploy → update →
 * destroy for every resource type, against an in-memory fake of Azure
 * Resource Manager (see `test/support/FakeArm.ts`). The official Azure SDK
 * clients make real HTTP calls to the fake.
 */
import * as Test from "@alchemy.run/test/Bun";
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

const stackFor = (opts: { tag: string; image: string; setting: string }) =>
  Effect.gen(function* () {
    const group = yield* Azure.Resources.ResourceGroup("rg", { tags: { env: opts.tag } });
    const resourceGroup = group.resourceGroupName;

    const identity = yield* Azure.ManagedIdentity.UserAssignedIdentity("id", { resourceGroup });

    const account = yield* Azure.Storage.StorageAccount("files", { resourceGroup, tags: { env: opts.tag } });
    const container = yield* Azure.Storage.BlobContainer("uploads", {
      resourceGroup,
      storageAccount: account.storageAccountName,
    });
    const grant = yield* Azure.Authorization.RoleAssignment("id-writes-blobs", {
      scope: account.storageAccountId,
      roleDefinitionId: Azure.Authorization.BuiltInRole.StorageBlobDataContributor,
      principalId: identity.principalId,
      principalType: "ServicePrincipal",
    });

    const vault = yield* Azure.KeyVault.Vault("kv", { resourceGroup });

    const plan = yield* Azure.Web.AppServicePlan("plan", { resourceGroup });
    const site = yield* Azure.Web.WebApp("site", {
      resourceGroup,
      serverFarmId: plan.appServicePlanId,
      linuxFxVersion: "NODE|22-lts",
      appSettings: { SETTING: opts.setting, SECRET: Redacted.make("s3cret") },
      identity: { systemAssigned: true, userAssigned: [identity.identityId] },
    });

    const env = yield* Azure.ContainerApps.ManagedEnvironment("env", { resourceGroup });
    const app = yield* Azure.ContainerApps.ContainerApp("api", {
      resourceGroup,
      environmentId: env.environmentId,
      identity: { userAssigned: [identity.identityId] },
      secrets: { token: Redacted.make("t0ken") },
      containers: [
        {
          image: opts.image,
          env: { AZURE_CLIENT_ID: identity.clientId, TOKEN: { secretRef: "token" } },
        },
      ],
      ingress: { targetPort: 80 },
    });

    const bus = yield* Azure.ServiceBus.Namespace("bus", { resourceGroup });
    const queue = yield* Azure.ServiceBus.Queue("orders", {
      resourceGroup,
      namespace: bus.namespaceName,
    });

    const cosmos = yield* Azure.CosmosDB.DatabaseAccount("db", { resourceGroup });

    return {
      group: group.resourceGroupName,
      identity: identity.principalId,
      account: account.storageAccountName,
      blob: account.primaryEndpoints.blob,
      container: container.containerName,
      grant: grant.name,
      vaultUri: vault.vaultUri,
      vaultTenant: vault.tenantId,
      siteUrl: site.url,
      appUrl: app.url,
      queue: queue.queueName,
      bus: bus.fullyQualifiedNamespace,
      cosmos: cosmos.documentEndpoint,
    };
  });

const writesSince = (start: number) => arm.writes.slice(start);

test.provider(
  "deploy, redeploy, update and destroy every resource type",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      // Create.
      const out = yield* stack.deploy(stackFor({ tag: "a", image: "nginx:1", setting: "one" }));
      expect(out.account).toMatch(/^[a-z][a-z0-9]{2,23}$/);
      expect(out.blob).toBe(`https://${out.account}.blob.core.windows.net/`);
      expect(out.grant).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(out.vaultTenant).toBe(arm.tenantId);
      expect(out.siteUrl).toMatch(/^https:\/\/.+\.azurewebsites\.net$/);
      expect(out.appUrl).toMatch(/^https:\/\/.+\.azurecontainerapps\.io$/);
      expect(out.bus).toMatch(/\.servicebus\.windows\.net$/);

      const groupKey = `/subscriptions/${arm.subscriptionId}/resourcegroups/${out.group}`.toLowerCase();
      const group = arm.resources.get(groupKey);
      expect(group.tags).toMatchObject({ env: "a", "alchemy::id": "rg" });

      const appSettings = [...arm.resources.entries()].find(([k]) => k.endsWith("/config/appsettings"))?.[1];
      expect(appSettings.properties).toEqual({ SETTING: "one", SECRET: "s3cret" });

      // Serverless Cosmos goes out as capacityMode (the 2026 API rejects the old capability).
      const cosmos = [...arm.resources.entries()].find(([k]) => k.includes("/databaseaccounts/"))?.[1];
      expect(cosmos.properties.capacityMode).toBe("Serverless");
      expect(cosmos.properties.capabilities ?? []).toEqual([]);

      // Redeploy with identical props: every provider observes and writes nothing.
      let mark = arm.writes.length;
      yield* stack.deploy(stackFor({ tag: "a", image: "nginx:1", setting: "one" }), { force: true });
      expect(writesSince(mark)).toEqual([]);

      // Update: tags, a container image and an app setting change in place.
      mark = arm.writes.length;
      const updated = yield* stack.deploy(stackFor({ tag: "b", image: "nginx:2", setting: "two" }));
      expect(updated.account).toBe(out.account);
      expect(updated.group).toBe(out.group);
      const updates = writesSince(mark);
      expect(updates.some((w) => w.startsWith("PATCH") && w.toLowerCase().endsWith(groupKey))).toBe(true);
      expect(updates.some((w) => /PATCH .*storageAccounts\//i.test(w))).toBe(true);
      expect(updates.some((w) => /PUT .*containerApps\//i.test(w))).toBe(true);
      expect(updates.some((w) => /PUT .*config\/appsettings$/i.test(w))).toBe(true);
      // Nothing was deleted or replaced.
      expect(updates.filter((w) => w.startsWith("DELETE"))).toEqual([]);
      const app = [...arm.resources.entries()].find(([k]) => k.includes("/containerapps/"))?.[1];
      expect(app.properties.template.containers[0].image).toBe("nginx:2");

      // Destroy removes everything.
      yield* stack.destroy();
      expect([...arm.resources.keys()].filter((k) => !k.endsWith("/config/appsettings"))).toEqual([]);
    }),
  { timeout: 120_000 },
);

test.provider(
  "changing an immutable prop replaces the resource",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const deploy = (isHnsEnabled: boolean) =>
        stack.deploy(
          Effect.gen(function* () {
            const group = yield* Azure.Resources.ResourceGroup("rg");
            const account = yield* Azure.Storage.StorageAccount("lake", {
              resourceGroup: group.resourceGroupName,
              isHnsEnabled,
            });
            return { account: account.storageAccountName, id: account.storageAccountId };
          }),
        );

      const before = yield* deploy(false);
      const after = yield* deploy(true);
      // A generated name comes from the instance ID, so the replacement gets a new one.
      expect(after.account).not.toBe(before.account);
      expect(arm.resources.has(before.id.toLowerCase())).toBe(false);
      expect(arm.resources.get(after.id.toLowerCase()).properties.isHnsEnabled).toBe(true);

      yield* stack.destroy();
      expect(arm.resources.size).toBe(0);
    }),
  { timeout: 60_000 },
);
