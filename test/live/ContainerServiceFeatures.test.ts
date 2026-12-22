/**
 * Live: an AKS cluster with its optional features turned on (Container
 * Insights, managed Prometheus, Key Vault CSI, Azure Policy, application
 * routing, image cleaner, KEDA, VPA, CSI drivers, autoscaler profile,
 * node resource group lockdown, run command off, SSH key, outbound load
 * balancer settings, Entra with Azure RBAC), a user pool with upgrade
 * settings, both managed maintenance windows, a managed namespace, and a node
 * pool snapshot. (Identity bindings need the `IdentityBindingPreview`
 * feature registered, so they are covered offline only.) Then an in-place update (features
 * toggled, Istio added, windows and settings changed), each deploy followed
 * by a forced redeploy that must send Azure zero writes.
 *
 * Cost: one Standard_B2s node for about 30-40 minutes (the user pool
 * autoscales from zero), a Free tier control plane, and a Log Analytics
 * workspace capped at 0.1 GB/day.
 *
 *   AZURE_TOKEN_CREDENTIALS=AzureCliCredential ALCHEMY_AZURE_LIVE=1 \
 *   AZURE_SUBSCRIPTION_ID=... AZURE_LOCATION=eastus2 \
 *   bun test test/live/ContainerServiceFeatures.test.ts --timeout 9000000
 */
import { expect } from "bun:test";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import { generateKeyPairSync } from "node:crypto";
import * as Azure from "../../src/index.ts";
import { enabled, groupExists, test, writes } from "../support/Live.ts";

// An RSA public key in OpenSSH format for the nodes' admin account.
const sshKey = (() => {
  const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = publicKey.export({ format: "jwk" }) as { n: string; e: string };
  const mpint = (b64: string) => {
    let bytes = Buffer.from(b64, "base64url");
    if (bytes[0]! & 0x80) bytes = Buffer.concat([Buffer.from([0]), bytes]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(bytes.length);
    return Buffer.concat([len, bytes]);
  };
  const type = Buffer.from("ssh-rsa");
  const typeLen = Buffer.alloc(4);
  typeLen.writeUInt32BE(type.length);
  return `ssh-rsa ${Buffer.concat([typeLen, type, mpint(jwk.e), mpint(jwk.n)]).toString("base64")}`;
})();

interface Version {
  kv: boolean;
  mesh: boolean;
  idle: number;
  unneeded: string;
  surge: string;
  day: "Sunday" | "Saturday";
  team: string;
  scaleDown: "Delete" | "Deallocate";
}

const program = (v: Version) =>
  Effect.gen(function* () {
    const group = yield* Azure.Resources.ResourceGroup("rg");
    const resourceGroup = group.resourceGroupName;
    const logs = yield* Azure.Monitor.LogAnalyticsWorkspace("logs", { resourceGroup, dailyQuotaGb: 0.1, purgeOnDelete: true });
    const cluster = yield* Azure.ContainerService.ManagedCluster("aks", {
      resourceGroup,
      systemPool: { vmSize: "Standard_B2s", count: 1, upgradeSettings: { maxSurge: v.surge } },
      autoUpgrade: { channel: "patch", nodeOS: "NodeImage" },
      entra: { azureRbac: true },
      network: { loadBalancer: { managedOutboundIPs: 1, idleTimeoutInMinutes: v.idle } },
      containerInsights: { logAnalyticsWorkspaceId: logs.workspaceId },
      managedPrometheus: true,
      keyVaultSecretsProvider: v.kv ? { rotation: true } : false,
      azurePolicy: true,
      applicationRouting: true,
      serviceMesh: v.mesh ? { revisions: ["asm-1-30"] } : false,
      imageCleaner: { intervalHours: 48 },
      keda: true,
      verticalPodAutoscaler: true,
      storageDrivers: { blob: true },
      autoscalerProfile: { scaleDownUnneededTime: v.unneeded },
      nodeResourceGroupLockdown: "ReadOnly",
      disableRunCommand: true,
      sshPublicKey: sshKey,
    });
    const pool = yield* Azure.ContainerService.AgentPool("work", {
      resourceGroup,
      cluster: cluster.clusterName,
      vmSize: "Standard_B2s",
      minCount: 0,
      maxCount: 1,
      upgradeSettings: { maxSurge: "1", drainTimeoutInMinutes: 15 },
      scaleDownMode: v.scaleDown,
      nodeLabels: { workload: "batch" },
      // Test teardown: system pods that spilled onto this pool mustn't block its delete.
      ignorePodDisruptionBudgetOnDelete: true,
    });
    const upgrades = yield* Azure.ContainerService.MaintenanceConfiguration("upgrades", {
      resourceGroup,
      cluster: cluster.clusterName,
      name: "aksManagedAutoUpgradeSchedule",
      schedule: { weekly: { dayOfWeek: v.day } },
      startTime: "01:00",
      notAllowedDates: [{ start: "2027-12-20", end: "2028-01-03" }],
    });
    yield* Azure.ContainerService.MaintenanceConfiguration("node-os", {
      resourceGroup,
      cluster: cluster.clusterName,
      name: "aksManagedNodeOSUpgradeSchedule",
      schedule: { daily: { intervalDays: 1 } },
      startTime: "02:00",
    });
    const ns = yield* Azure.ContainerService.ManagedNamespace("team", {
      resourceGroup,
      cluster: cluster.clusterName,
      name: "team-a",
      labels: { team: v.team },
      defaultResourceQuota: { cpuRequest: "1000m", cpuLimit: "2000m", memoryRequest: "1024Mi", memoryLimit: "2048Mi" },
      defaultNetworkPolicy: { ingress: "AllowSameNamespace", egress: "AllowAll" },
    });
    const snapshot = yield* Azure.ContainerService.Snapshot("golden", {
      resourceGroup,
      sourceAgentPoolId: Output.interpolate`${cluster.clusterId}/agentPools/system`,
    });
    return {
      resourceGroup,
      clusterId: cluster.clusterId,
      addonIdentities: cluster.addonIdentities,
      poolId: pool.agentPoolId,
      upgradesId: upgrades.maintenanceConfigurationId,
      namespaceId: ns.namespaceId,
      nodeImage: snapshot.nodeImageVersion,
    };
  });

const v1: Version = { kv: true, mesh: false, idle: 10, unneeded: "5m", surge: "33%", day: "Sunday", team: "a", scaleDown: "Deallocate" };
const v2: Version = { kv: false, mesh: true, idle: 20, unneeded: "10m", surge: "50%", day: "Saturday", team: "b", scaleDown: "Delete" };

test.provider.skipIf(!enabled)("AKS features, pool settings and child resources", (stack) =>
  Effect.gen(function* () {
    yield* stack.destroy();
    const out = yield* stack.deploy(program(v1));
    expect(Object.keys(out.addonIdentities).sort()).toEqual(
      expect.arrayContaining(["applicationRouting", "azurePolicy", "keyVaultSecretsProvider"]),
    );
    expect(out.nodeImage).toBeTruthy();
    expect(out.namespaceId).toContain("/managedNamespaces/team-a");

    writes.length = 0;
    yield* stack.deploy(program(v1), { force: true });
    expect(writes).toEqual([]);

    const out2 = yield* stack.deploy(program(v2));
    expect(out2.clusterId).toBe(out.clusterId);
    expect(out2.addonIdentities.keyVaultSecretsProvider).toBeUndefined();

    writes.length = 0;
    yield* stack.deploy(program(v2), { force: true });
    expect(writes).toEqual([]);

    yield* stack.destroy();
    expect(yield* groupExists(out.resourceGroup)).toBe(false);
  }).pipe(Effect.onError(() => stack.destroy().pipe(Effect.ignore))),
);
