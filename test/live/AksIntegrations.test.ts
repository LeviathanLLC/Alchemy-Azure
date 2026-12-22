/**
 * Live: an AKS cluster wired to the services around it, the way the docs
 * show it:
 * - Container Insights with managed identity auth: a data collection rule
 *   to a Log Analytics workspace, associated with the cluster.
 * - Managed Prometheus: an Azure Monitor workspace, a data collection
 *   endpoint and rule, and both associations with the cluster.
 * - Backup for AKS: a backup vault and AKS policy, the backup extension
 *   writing to a blob container, a trusted access binding from the vault,
 *   and the four role assignments. With ALCHEMY_LIVE_AKS_BACKUP=1 also a
 *   backup instance that reaches ProtectionConfigured. Azure keeps a deleted
 *   backup instance soft-deleted for 14 days, which blocks deleting its
 *   policy and vault, so that run leaves the resource group behind (free) to
 *   delete after Azure purges the instance.
 * Deploys, redeploys with zero writes, destroys.
 *
 * Cost: one Standard_B4ms node for about 40 minutes, a Free tier control
 * plane, a Log Analytics workspace capped at 0.1 GB/day, and a few MB of
 * blob storage.
 *
 *   AZURE_TOKEN_CREDENTIALS=AzureCliCredential ALCHEMY_AZURE_LIVE=1 \
 *   AZURE_SUBSCRIPTION_ID=... AZURE_LOCATION=eastus2 \
 *   bun test test/live/AksIntegrations.test.ts --timeout 9000000
 */
import { expect } from "bun:test";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import * as Azure from "../../src/index.ts";
import { credential, enabled, lifecycle, subscriptionId, test } from "../support/Live.ts";

const { BuiltInRole } = Azure.Authorization;
const withBackupInstance = process.env.ALCHEMY_LIVE_AKS_BACKUP === "1";

/** The tenant of the signed-in identity, from its ARM token. */
const tenantId = Effect.promise(async () => {
  const token = await credential.getToken("https://management.azure.com/.default");
  return JSON.parse(Buffer.from(token!.token.split(".")[1]!, "base64url").toString()).tid as string;
});

test.provider.skipIf(!enabled)("AKS integrations: Container Insights, managed Prometheus, Backup for AKS", (stack) =>
  Effect.gen(function* () {
    const tenant = yield* tenantId;
    yield* lifecycle(
      stack,
      Effect.gen(function* () {
        const group = yield* Azure.Resources.ResourceGroup("rg");
        const resourceGroup = group.resourceGroupName;
        const snapshots = yield* Azure.Resources.ResourceGroup("snapshots");
        const logs = yield* Azure.Monitor.LogAnalyticsWorkspace("logs", { resourceGroup, dailyQuotaGb: 0.1, purgeOnDelete: true });

        const cluster = yield* Azure.ContainerService.ManagedCluster("aks", {
          resourceGroup,
          // One 4 vCPU / 16 GB node: the monitoring agents and the backup extension
          // don't fit on B2s nodes (its Helm install times out).
          systemPool: { vmSize: "Standard_B4ms", count: 1 },
          autoUpgrade: { channel: "none" },
          containerInsights: { logAnalyticsWorkspaceId: logs.workspaceId },
          managedPrometheus: true,
        });

        // Container Insights.
        const ci = yield* Azure.Monitor.DataCollectionRule("ci-dcr", {
          resourceGroup,
          kind: "Linux",
          dataSources: {
            extensions: [
              {
                name: "ContainerInsightsExtension",
                extensionName: "ContainerInsights",
                streams: ["Microsoft-ContainerInsights-Group-Default"],
                extensionSettings: {
                  dataCollectionSettings: { interval: "1m", namespaceFilteringMode: "Off", enableContainerLogV2: true },
                },
              },
            ],
          },
          destinations: { logAnalytics: [{ name: "ciworkspace", workspaceResourceId: logs.workspaceId }] },
          dataFlows: [{ streams: ["Microsoft-ContainerInsights-Group-Default"], destinations: ["ciworkspace"] }],
        });
        yield* Azure.Monitor.DataCollectionRuleAssociation("ci-dcra", {
          resourceId: cluster.clusterId,
          name: "ContainerInsightsExtension",
          dataCollectionRuleId: ci.ruleId,
        });

        // Managed Prometheus.
        const amw = yield* Azure.Monitor.AzureMonitorWorkspace("prometheus", { resourceGroup });
        const dce = yield* Azure.Monitor.DataCollectionEndpoint("prom-dce", { resourceGroup, kind: "Linux" });
        const prom = yield* Azure.Monitor.DataCollectionRule("prom-dcr", {
          resourceGroup,
          kind: "Linux",
          dataCollectionEndpointId: dce.endpointId,
          dataSources: {
            prometheusForwarder: [{ name: "PrometheusDataSource", streams: ["Microsoft-PrometheusMetrics"], labelIncludeFilter: {} }],
          },
          destinations: { monitoringAccounts: [{ name: "MonitoringAccount1", accountResourceId: amw.workspaceId }] },
          dataFlows: [{ streams: ["Microsoft-PrometheusMetrics"], destinations: ["MonitoringAccount1"] }],
        });
        yield* Azure.Monitor.DataCollectionRuleAssociation("prom-dcra", {
          resourceId: cluster.clusterId,
          name: "ContainerInsightsMetricsExtension",
          dataCollectionRuleId: prom.ruleId,
        });
        yield* Azure.Monitor.DataCollectionRuleAssociation("prom-dcea", {
          resourceId: cluster.clusterId,
          dataCollectionEndpointId: dce.endpointId,
        });

        // Backup for AKS.
        const vault = yield* Azure.DataProtection.BackupVault("vault", { resourceGroup });
        const policy = yield* Azure.DataProtection.BackupPolicy("aks-policy", {
          resourceGroup,
          vault: vault.vaultName,
          datasourceType: "Microsoft.ContainerService/managedClusters",
          schedule: ["R/2025-01-01T02:00:00+00:00/PT4H"],
          retention: "P7D",
        });
        const backupData = yield* Azure.Storage.StorageAccount("aksbackup", { resourceGroup, sku: "Standard_LRS" });
        const container = yield* Azure.Storage.BlobContainer("aksbackup-container", {
          resourceGroup,
          storageAccount: backupData.storageAccountName,
        });
        const extension = yield* Azure.KubernetesConfiguration.Extension("backup", {
          clusterId: cluster.clusterId,
          extensionType: "microsoft.dataprotection.kubernetes",
          releaseTrain: "stable",
          configurationSettings: {
            "configuration.backupStorageLocation.bucket": container.containerName,
            "configuration.backupStorageLocation.config.resourceGroup": resourceGroup,
            "configuration.backupStorageLocation.config.storageAccount": backupData.storageAccountName,
            "configuration.backupStorageLocation.config.subscriptionId": subscriptionId,
            // Entra auth with the extension identity, as `az k8s-extension create` sets up:
            // without it the extension needs the storage account key.
            "configuration.backupStorageLocation.config.useAAD": "true",
            "configuration.backupStorageLocation.config.storageAccountURI": Output.interpolate`https://${backupData.storageAccountName}.blob.core.windows.net/`,
            "credentials.tenantId": tenant,
          },
        });
        const grants = [
          ["ext-blob", backupData.storageAccountId, BuiltInRole.StorageBlobDataContributor, extension.principalId],
          ["vault-cluster", cluster.clusterId, BuiltInRole.Reader, vault.principalId],
          ["vault-snapshots", snapshots.resourceGroupId, BuiltInRole.Reader, vault.principalId],
          ["cluster-snapshots", snapshots.resourceGroupId, BuiltInRole.Contributor, cluster.principalId],
        ] as const;
        const prerequisites: unknown[] = [extension.extensionId];
        for (const [id, scope, role, principalId] of grants) {
          const grant = yield* Azure.Authorization.RoleAssignment(id, {
            scope,
            roleDefinitionId: role,
            principalId,
            principalType: "ServicePrincipal",
          });
          prerequisites.push(grant.roleAssignmentId);
        }
        const access = yield* Azure.ContainerService.TrustedAccessRoleBinding("vault-access", {
          resourceGroup,
          cluster: cluster.clusterName,
          sourceResourceId: vault.vaultId,
          roles: ["Microsoft.DataProtection/backupVaults/backup-operator"],
        });
        if (!withBackupInstance) {
          return { resourceGroup, protection: undefined, binding: access.bindingId, extensionPrincipal: extension.principalId };
        }
        const instance = yield* Azure.DataProtection.BackupInstance("aks-backup", {
          resourceGroup,
          vault: vault.vaultName,
          policyId: policy.policyId,
          datasourceId: cluster.clusterId,
          datasourceType: "Microsoft.ContainerService/managedClusters",
          snapshotResourceGroupId: snapshots.resourceGroupId,
          kubernetes: { excludedNamespaces: ["kube-system"] },
          dependsOn: [...prerequisites, access.bindingId],
        });
        return { resourceGroup, protection: instance.protectionState, binding: access.bindingId, extensionPrincipal: extension.principalId };
      }),
      (out) => {
        if (withBackupInstance) expect(out.protection).toBe("ProtectionConfigured");
        expect(out.binding).toContain("/trustedAccessRoleBindings/");
        expect(out.extensionPrincipal).toBeTruthy();
      },
    );
  }),
);
