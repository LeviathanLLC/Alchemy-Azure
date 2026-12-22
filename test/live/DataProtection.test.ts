/**
 * Live: a locally redundant Backup vault (always-on soft delete, which only
 * keeps vault-tier data: nothing here stores data in the vault), an
 * operational blob backup policy protecting a small storage account, and an AKS backup policy (policies are free; the AKS
 * backup instance needs a cluster with the Backup extension and is covered
 * separately). Operational blob backup stores nothing in the vault, so the
 * run costs next to nothing.
 *
 *   AZURE_TOKEN_CREDENTIALS=AzureCliCredential ALCHEMY_AZURE_LIVE=1 \
 *   AZURE_SUBSCRIPTION_ID=... AZURE_LOCATION=eastus2 \
 *   bun test test/live/DataProtection.test.ts --timeout 9000000
 */
import { expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Azure from "../../src/index.ts";
import { enabled, lifecycle, test } from "../support/Live.ts";


test.provider.skipIf(!enabled)("backup: vault, blob and AKS policies, blob backup instance", (stack) =>
  lifecycle(
    stack,
    Effect.gen(function* () {
      const group = yield* Azure.Resources.ResourceGroup("rg");
      const resourceGroup = group.resourceGroupName;
      const vault = yield* Azure.DataProtection.BackupVault("vault", {
        resourceGroup,
        softDeleteRetentionDays: 14,
      });
      const account = yield* Azure.Storage.StorageAccount("data", { resourceGroup, sku: "Standard_LRS" });
      const grant = yield* Azure.Authorization.RoleAssignment("vault-blob-backup", {
        scope: account.storageAccountId,
        roleDefinitionId: Azure.DataProtection.BackupRole.StorageAccountBackupContributor,
        principalId: vault.principalId,
        principalType: "ServicePrincipal",
      });
      const blobPolicy = yield* Azure.DataProtection.BackupPolicy("blob-policy", {
        resourceGroup,
        vault: vault.vaultName,
        datasourceType: "Microsoft.Storage/storageAccounts/blobServices",
        retention: "P7D",
      });
      const aksPolicy = yield* Azure.DataProtection.BackupPolicy("aks-policy", {
        resourceGroup,
        vault: vault.vaultName,
        datasourceType: "Microsoft.ContainerService/managedClusters",
        schedule: ["R/2025-01-01T02:00:00+00:00/PT4H"],
        retention: "P7D",
        taggedRetention: [{ tag: "Daily", duration: "P14D", criteria: "FirstOfDay" }],
      });
      const blobs = yield* Azure.DataProtection.BackupInstance("blobs", {
        resourceGroup,
        vault: vault.vaultName,
        policyId: blobPolicy.policyId,
        datasourceId: account.storageAccountId,
        datasourceType: "Microsoft.Storage/storageAccounts/blobServices",
        dependsOn: [grant.roleAssignmentId],
      });
      return {
        resourceGroup,
        principalId: vault.principalId,
        aksPolicyId: aksPolicy.policyId,
        state: blobs.protectionState,
      };
    }),
    (out) => {
      expect(out.principalId).toMatch(/^[0-9a-f-]{36}$/);
      expect(out.aksPolicyId).toContain("/backupPolicies/");
      expect(out.state).toBe("ProtectionConfigured");
    },
  ),
);
