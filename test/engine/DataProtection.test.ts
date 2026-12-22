/**
 * Backup vaults, policies and instances (blobs and AKS) through the real
 * Alchemy engine and the official `@azure/arm-dataprotection` client,
 * against the in-memory fake ARM.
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
    if (/microsoft\.dataprotection\/backupvaults\/[^/]+$/.test(lower)) {
      if (body.identity?.type === "SystemAssigned") body.identity.principalId ??= "44444444-4444-4444-8444-444444444444";
      body.properties.securitySettings ??= { softDeleteSettings: { state: "AlwaysOn", retentionDurationInDays: 14 } };
    } else if (/\/backupinstances\/[^/]+$/.test(lower)) {
      body.properties.currentProtectionState = "ProtectionConfigured";
      body.properties.protectionStatus = { status: "ProtectionConfigured" };
    }
  },
  handle: ({ method, path }) =>
    method === "POST" && path.toLowerCase().endsWith("/validateforbackup")
      ? Response.json({ jobId: "job-1", objectType: "OperationJobExtendedInfo" })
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
  alerts: boolean;
  blobRetention: string;
  excluded: string[];
}

const CLUSTER = `/subscriptions/${arm.subscriptionId}/resourceGroups/apps/providers/Microsoft.ContainerService/managedClusters/aks1`;

const program = (o: Shape) =>
  Effect.gen(function* () {
    const group = yield* Azure.Resources.ResourceGroup("rg");
    const resourceGroup = group.resourceGroupName;
    const snapshots = yield* Azure.Resources.ResourceGroup("snapshots");
    const vault = yield* Azure.DataProtection.BackupVault("vault", {
      resourceGroup,
      softDeleteRetentionDays: 14,
      alertsForAllJobFailures: o.alerts,
    });
    const blobPolicy = yield* Azure.DataProtection.BackupPolicy("blob-policy", {
      resourceGroup,
      vault: vault.vaultName,
      datasourceType: "Microsoft.Storage/storageAccounts/blobServices",
      retention: o.blobRetention,
    });
    const aksPolicy = yield* Azure.DataProtection.BackupPolicy("aks-policy", {
      resourceGroup,
      vault: vault.vaultName,
      datasourceType: "Microsoft.ContainerService/managedClusters",
      schedule: ["R/2025-01-01T02:00:00+00:00/PT4H"],
      taggedRetention: [{ tag: "Daily", duration: "P30D", criteria: "FirstOfDay" }],
    });
    const account = yield* Azure.Storage.StorageAccount("data", { resourceGroup });
    const blobs = yield* Azure.DataProtection.BackupInstance("blobs", {
      resourceGroup,
      vault: vault.vaultName,
      policyId: blobPolicy.policyId,
      datasourceId: account.storageAccountId,
      datasourceType: "Microsoft.Storage/storageAccounts/blobServices",
    });
    const aks = yield* Azure.DataProtection.BackupInstance("aks", {
      resourceGroup,
      vault: vault.vaultName,
      policyId: aksPolicy.policyId,
      datasourceId: CLUSTER,
      datasourceType: "Microsoft.ContainerService/managedClusters",
      snapshotResourceGroupId: snapshots.resourceGroupId,
      kubernetes: { excludedNamespaces: o.excluded },
    });
    return {
      vaultId: vault.vaultId,
      principalId: vault.principalId,
      blobPolicyId: blobPolicy.policyId,
      aksPolicyId: aksPolicy.policyId,
      blobsId: blobs.backupInstanceId,
      aksId: aks.backupInstanceId,
      state: blobs.protectionState,
    };
  });

const get = (id: string) => arm.resources.get(id.toLowerCase());

test.provider(
  "backup vault, policies and blob + AKS instances lifecycle",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      // Create.
      const v1: Shape = { alerts: true, blobRetention: "P30D", excluded: ["kube-system"] };
      const out = yield* stack.deploy(program(v1));
      const vault = get(out.vaultId);
      expect(vault.identity.type).toBe("SystemAssigned");
      expect(vault.properties.storageSettings).toEqual([{ datastoreType: "VaultStore", type: "LocallyRedundant" }]);
      expect(vault.properties.securitySettings.softDeleteSettings).toEqual({ state: "AlwaysOn", retentionDurationInDays: 14 });
      expect(out.principalId).toBe("44444444-4444-4444-8444-444444444444");
      expect(out.state).toBe("ProtectionConfigured");

      const blobPolicy = get(out.blobPolicyId).properties;
      expect(blobPolicy.datasourceTypes).toEqual(["Microsoft.Storage/storageAccounts/blobServices"]);
      expect(blobPolicy.policyRules).toHaveLength(1);
      expect(blobPolicy.policyRules[0].lifecycles[0].deleteAfter.duration).toBe("P30D");
      const aksPolicy = get(out.aksPolicyId).properties;
      const backupRule = aksPolicy.policyRules.find((r: any) => r.objectType === "AzureBackupRule");
      expect(backupRule.name).toBe("BackupHourly");
      expect(backupRule.backupParameters.backupType).toBe("Incremental");
      expect(backupRule.trigger.taggingCriteria.map((t: any) => t.tagInfo.tagName)).toEqual(["Default", "Daily"]);

      const aks = get(out.aksId).properties;
      expect(aks.dataSourceInfo.resourceType).toBe("Microsoft.ContainerService/managedClusters");
      expect(aks.dataSourceSetInfo.resourceID).toBe(CLUSTER);
      expect(aks.policyInfo.policyParameters.dataStoreParametersList[0].resourceGroupId).toMatch(/\/resourcegroups\/.*snapshots/i);
      expect(aks.policyInfo.policyParameters.backupDatasourceParametersList[0]).toMatchObject({
        objectType: "KubernetesClusterBackupDatasourceParameters",
        snapshotVolumes: true,
        includeClusterScopeResources: true,
        excludedNamespaces: ["kube-system"],
      });
      const blobs = get(out.blobsId).properties;
      expect(blobs.dataSourceInfo.resourceType).toBe("Microsoft.Storage/storageAccounts");
      expect(blobs.dataSourceSetInfo).toBeUndefined();
      expect(arm.writes.filter((w) => w.endsWith("/validateForBackup"))).toHaveLength(2);

      // Unchanged redeploy: no writes.
      arm.writes.length = 0;
      yield* stack.deploy(program(v1), { force: true });
      expect(arm.writes).toEqual([]);

      // Update in place (vault alerts, AKS namespaces); replace the blob policy,
      // which moves the blob instance to the new policy.
      arm.writes.length = 0;
      const v2: Shape = { alerts: false, blobRetention: "P60D", excluded: ["kube-system", "tmp"] };
      const out2 = yield* stack.deploy(program(v2));
      expect(out2.vaultId).toBe(out.vaultId);
      expect(out2.aksId).toBe(out.aksId);
      expect(out2.blobsId).toBe(out.blobsId);
      expect(out2.blobPolicyId).not.toBe(out.blobPolicyId);
      expect(get(out.blobPolicyId)).toBeUndefined();
      expect(get(out2.blobPolicyId).properties.policyRules[0].lifecycles[0].deleteAfter.duration).toBe("P60D");
      expect(get(out.blobsId).properties.policyInfo.policyId).toBe(out2.blobPolicyId);
      expect(get(out.vaultId).properties.monitoringSettings.azureMonitorAlertSettings.alertsForAllJobFailures).toBe("Disabled");
      expect(
        get(out.aksId).properties.policyInfo.policyParameters.backupDatasourceParametersList[0].excludedNamespaces,
      ).toEqual(["kube-system", "tmp"]);
      const deletes = arm.writes.filter((w) => w.startsWith("DELETE"));
      expect(deletes).toEqual([`DELETE ${out.blobPolicyId}`]);

      // And it settles.
      arm.writes.length = 0;
      yield* stack.deploy(program(v2), { force: true });
      expect(arm.writes).toEqual([]);

      yield* stack.destroy();
      expect([...arm.resources.keys()]).toEqual([]);
    }),
  { timeout: 120_000 },
);
