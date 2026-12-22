/**
 * Live smoke test against a real Azure subscription. Skipped unless
 * `ALCHEMY_AZURE_LIVE=1` and `AZURE_SUBSCRIPTION_ID` are set; credentials come
 * from `DefaultAzureCredential` (`az login`, a service principal in env, ...).
 * The identity needs Contributor + User Access Administrator (or Owner) on
 * the subscription. Costs a few cents; everything is destroyed at the end.
 *
 *   ALCHEMY_AZURE_LIVE=1 AZURE_SUBSCRIPTION_ID=... bun run test:live
 */
import { ResourceManagementClient } from "@azure/arm-resources";
import { StorageManagementClient } from "@azure/arm-storage";
import { DefaultAzureCredential } from "@azure/identity";
import * as Test from "@alchemy.run/test/Bun";
import { expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Azure from "../../src/index.ts";

const enabled = process.env.ALCHEMY_AZURE_LIVE === "1" && !!process.env.AZURE_SUBSCRIPTION_ID;
const subscriptionId = process.env.AZURE_SUBSCRIPTION_ID ?? "";
const credential = new DefaultAzureCredential();

const { test } = Test.make({
  providers: Azure.providers().pipe(
    Layer.provideMerge(Azure.location(process.env.AZURE_LOCATION ?? "eastus")),
  ),
});

const exists = (f: () => Promise<unknown>) =>
  Effect.promise(() =>
    f().then(
      () => true,
      (e: any) => (e?.statusCode === 404 ? false : Promise.reject(e)),
    ),
  );

test.provider.skipIf(!enabled)(
  "resource group, identity, storage, container, role assignment, key vault",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      const program = (tag: string) =>
        Effect.gen(function* () {
          const group = yield* Azure.Resources.ResourceGroup("rg", { tags: { smoke: tag } });
          const resourceGroup = group.resourceGroupName;
          const identity = yield* Azure.ManagedIdentity.UserAssignedIdentity("identity", { resourceGroup });
          const account = yield* Azure.Storage.StorageAccount("account", { resourceGroup, tags: { smoke: tag } });
          const container = yield* Azure.Storage.BlobContainer("container", {
            resourceGroup,
            storageAccount: account.storageAccountName,
          });
          const grant = yield* Azure.Authorization.RoleAssignment("grant", {
            scope: container.containerId,
            roleDefinitionId: Azure.Authorization.BuiltInRole.StorageBlobDataReader,
            principalId: identity.principalId,
            principalType: "ServicePrincipal",
          });
          const vault = yield* Azure.KeyVault.Vault("vault", { resourceGroup, purgeOnDelete: true });
          return {
            group: resourceGroup,
            account: account.storageAccountName,
            container: container.containerName,
            grant: grant.roleAssignmentId,
            vaultUri: vault.vaultUri,
          };
        });

      const out = yield* stack.deploy(program("one"));
      const storage = new StorageManagementClient(credential, subscriptionId);
      const resources = new ResourceManagementClient(credential, subscriptionId);

      const account = yield* Effect.promise(() => storage.storageAccounts.getProperties(out.group, out.account));
      expect(account.tags?.smoke).toBe("one");
      expect(account.minimumTlsVersion).toBe("TLS1_2");
      expect(account.allowBlobPublicAccess).toBe(false);
      expect(yield* exists(() => storage.blobContainers.get(out.group, out.account, out.container))).toBe(true);
      expect(out.vaultUri).toMatch(/^https:\/\/.+\.vault\.azure\.net\/$/);

      // Update tags in place: same account, new tag.
      const updated = yield* stack.deploy(program("two"));
      expect(updated.account).toBe(out.account);
      const after = yield* Effect.promise(() => storage.storageAccounts.getProperties(out.group, out.account));
      expect(after.tags?.smoke).toBe("two");

      yield* stack.destroy();
      expect(yield* exists(() => resources.resourceGroups.get(out.group))).toBe(false);
    }),
  { timeout: 900_000 },
);
