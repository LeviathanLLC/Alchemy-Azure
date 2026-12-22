/**
 * AKS cluster features (add-ons, monitoring, security, autoscaling, outbound
 * settings), node pool settings, and the cluster's child resources
 * (maintenance windows, trusted access, managed namespaces, snapshots,
 * identity bindings) through the real Alchemy engine and
 * `@azure/arm-containerservice`, against the in-memory fake ARM.
 */
import * as Test from "@alchemy.run/test/Bun";
import { afterAll, expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Azure from "../../src/index.ts";
import { startFakeArm } from "../support/FakeArm.ts";

const KUBECONFIG = "apiVersion: v1\nkind: Config\nclusters: []\n";
const WORKSPACE = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/logs/providers/Microsoft.OperationalInsights/workspaces/main";
const VAULT = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/backup/providers/Microsoft.DataProtection/backupVaults/vault";

const addonIdentity = (name: string) => ({
  clientId: `${name}-client`,
  objectId: `${name}-object`,
  resourceId: `/identities/${name}`,
});

const arm = startFakeArm({
  enrich: (path, body) => {
    const lower = path.toLowerCase();
    if (/microsoft\.containerservice\/managedclusters\/[^/]+$/.test(lower)) {
      const p = body.properties;
      p.fqdn = `${p.dnsPrefix}-abc123.hcp.eastus.azmk8s.io`;
      p.currentKubernetesVersion = p.kubernetesVersion ?? "1.33.2";
      p.kubernetesVersion ??= "1.33";
      p.nodeResourceGroup ??= `MC_${body.name}`;
      if (p.oidcIssuerProfile?.enabled) p.oidcIssuerProfile.issuerURL = `https://oidc/${body.name}/`;
      p.identityProfile ??= { kubeletidentity: { objectId: "k", clientId: "c", resourceId: "/x" } };
      // AKS creates an identity per enabled add-on.
      for (const [key, addon] of Object.entries<any>(p.addonProfiles ?? {})) {
        if (addon.enabled) addon.identity ??= addonIdentity(key);
        else delete addon.identity;
      }
      if (p.ingressProfile?.webAppRouting?.enabled) p.ingressProfile.webAppRouting.identity ??= addonIdentity("approuting");
      // Azure fills in defaults the request left out.
      if (p.networkProfile?.loadBalancerProfile) p.networkProfile.loadBalancerProfile.effectiveOutboundIPs = [{ id: "/ip/1" }];
    } else if (/\/snapshots\/[^/]+$/.test(lower)) {
      Object.assign(body.properties, { kubernetesVersion: "1.33.2", nodeImageVersion: "img-1", osSku: "Ubuntu", vmSize: "Standard_D2s_v5" });
    } else if (/\/identitybindings\/[^/]+$/.test(lower)) {
      Object.assign(body.properties.managedIdentity, { clientId: "bound-client", objectId: "bound-object" });
      body.properties.oidcIssuer = { oidcIssuerUrl: "https://oidc/bound/" };
    } else if (/\/maintenanceconfigurations\/[^/]+$/.test(lower)) {
      // Azure picks a start date when none is given.
      if (body.properties.maintenanceWindow) body.properties.maintenanceWindow.startDate ??= "2026-12-01";
    }
  },
  handle: ({ method, path, body }, resources) => {
    const key = path.toLowerCase();
    if (method === "POST" && key.endsWith("/listclusterusercredential")) {
      return Response.json({ kubeconfigs: [{ name: "clusterUser", value: Buffer.from(KUBECONFIG).toString("base64") }] });
    }
    const pool = key.match(/^(.*microsoft\.containerservice\/managedclusters\/[^/]+)\/agentpools\/([^/]+)$/);
    if (method === "PUT" && pool) {
      const cluster = resources.get(pool[1]!);
      const profile = cluster?.properties?.agentPoolProfiles?.find((p: any) => p.name.toLowerCase() === pool[2]);
      if (profile) Object.assign(profile, body.properties);
    }
    return undefined;
  },
});
afterAll(() => arm.stop());

const { test } = Test.make({
  providers: Azure.providers().pipe(
    Layer.provide(
      Azure.fromCredential(arm.credential, { subscriptionId: arm.subscriptionId, resourceManagerEndpoint: arm.url }),
    ),
  ),
});

interface Version {
  kv: boolean;
  mesh: boolean;
  idle: number;
  unneeded: string;
  surge: string;
  scaleDown: "Delete" | "Deallocate";
  day: "Sunday" | "Saturday";
  roles: string[];
  team: string;
}

const program = (v: Version) =>
  Effect.gen(function* () {
    const group = yield* Azure.Resources.ResourceGroup("rg");
    const resourceGroup = group.resourceGroupName;
    const cluster = yield* Azure.ContainerService.ManagedCluster("aks", {
      resourceGroup,
      systemPool: {
        count: 1,
        upgradeSettings: { maxSurge: v.surge },
        nodeTaints: ["CriticalAddonsOnly=true:NoSchedule"],
      },
      network: { loadBalancer: { managedOutboundIPs: 1, idleTimeoutInMinutes: v.idle } },
      containerInsights: { logAnalyticsWorkspaceId: WORKSPACE },
      managedPrometheus: true,
      keyVaultSecretsProvider: v.kv ? { rotation: true } : false,
      azurePolicy: true,
      applicationRouting: true,
      serviceMesh: v.mesh ? { revisions: ["asm-1-26"], externalIngressGateway: true } : false,
      imageCleaner: { intervalHours: 48 },
      keda: true,
      verticalPodAutoscaler: false,
      storageDrivers: { blob: true },
      autoscalerProfile: { scaleDownUnneededTime: v.unneeded },
      nodeResourceGroupLockdown: "ReadOnly",
    });
    const pool = yield* Azure.ContainerService.AgentPool("work", {
      resourceGroup,
      cluster: cluster.clusterName,
      minCount: 0,
      maxCount: 3,
      osDiskType: "Ephemeral",
      upgradeSettings: { maxSurge: "1", drainTimeoutInMinutes: 15 },
      scaleDownMode: v.scaleDown,
      messageOfTheDay: "hello",
    });
    const window = yield* Azure.ContainerService.MaintenanceConfiguration("upgrades", {
      resourceGroup,
      cluster: cluster.clusterName,
      name: "aksManagedAutoUpgradeSchedule",
      schedule: { weekly: { dayOfWeek: v.day } },
      startTime: "01:00",
      notAllowedDates: [{ start: "2026-12-20", end: "2027-01-03" }],
    });
    const binding = yield* Azure.ContainerService.TrustedAccessRoleBinding("backup", {
      resourceGroup,
      cluster: cluster.clusterName,
      sourceResourceId: VAULT,
      roles: v.roles,
    });
    const ns = yield* Azure.ContainerService.ManagedNamespace("team", {
      resourceGroup,
      cluster: cluster.clusterName,
      name: "team-a",
      labels: { team: v.team },
      defaultResourceQuota: { cpuRequest: "1000m", cpuLimit: "2000m", memoryRequest: "1024Mi", memoryLimit: "2048Mi" },
      defaultNetworkPolicy: { ingress: "AllowSameNamespace" },
    });
    const snapshot = yield* Azure.ContainerService.Snapshot("golden", {
      resourceGroup,
      sourceAgentPoolId: pool.agentPoolId,
    });
    const identity = yield* Azure.ManagedIdentity.UserAssignedIdentity("shared", { resourceGroup });
    const bound = yield* Azure.ContainerService.IdentityBinding("shared-binding", {
      resourceGroup,
      cluster: cluster.clusterName,
      managedIdentityId: identity.identityId,
    });
    return {
      clusterId: cluster.clusterId,
      addonIdentities: cluster.addonIdentities,
      poolId: pool.agentPoolId,
      windowId: window.maintenanceConfigurationId,
      bindingId: binding.bindingId,
      namespaceId: ns.namespaceId,
      snapshotId: snapshot.snapshotId,
      nodeImage: snapshot.nodeImageVersion,
      boundId: bound.identityBindingId,
      boundClientId: bound.clientId,
    };
  });

const get = (id: string) => arm.resources.get(id.toLowerCase());
const writes = () => arm.writes.filter((w) => !w.toLowerCase().includes("listclusterusercredential"));

const v1: Version = {
  kv: true,
  mesh: false,
  idle: 10,
  unneeded: "5m",
  surge: "33%",
  scaleDown: "Deallocate",
  day: "Sunday",
  roles: ["Microsoft.DataProtection/backupVaults/backup-operator"],
  team: "a",
};

test.provider(
  "AKS features, pool settings and cluster child resources",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      const out = yield* stack.deploy(program(v1));
      const p = get(out.clusterId).properties;
      expect(p.addonProfiles.omsagent).toMatchObject({
        enabled: true,
        config: { logAnalyticsWorkspaceResourceID: WORKSPACE, useAADAuth: "true" },
      });
      expect(p.addonProfiles.azureKeyvaultSecretsProvider.config).toEqual({
        enableSecretRotation: "true",
        rotationPollInterval: "2m",
      });
      expect(p.addonProfiles.azurepolicy.enabled).toBe(true);
      expect(p.azureMonitorProfile.metrics.enabled).toBe(true);
      expect(p.ingressProfile.webAppRouting.enabled).toBe(true);
      expect(p.securityProfile).toMatchObject({
        workloadIdentity: { enabled: true },
        imageCleaner: { enabled: true, intervalHours: 48 },
      });
      expect(p.workloadAutoScalerProfile).toEqual({ keda: { enabled: true }, verticalPodAutoscaler: { enabled: false } });
      expect(p.storageProfile).toEqual({ blobCSIDriver: { enabled: true } });
      expect(p.autoScalerProfile["scale-down-unneeded-time"]).toBe("5m");
      expect(p.nodeResourceGroupProfile.restrictionLevel).toBe("ReadOnly");
      expect(p.networkProfile.loadBalancerProfile).toMatchObject({ managedOutboundIPs: { count: 1 }, idleTimeoutInMinutes: 10 });
      expect(p.agentPoolProfiles[0]).toMatchObject({
        upgradeSettings: { maxSurge: "33%" },
        nodeTaints: ["CriticalAddonsOnly=true:NoSchedule"],
      });
      expect(Object.keys(out.addonIdentities).sort()).toEqual([
        "applicationRouting",
        "azurePolicy",
        "containerInsights",
        "keyVaultSecretsProvider",
      ]);
      expect(out.addonIdentities.keyVaultSecretsProvider.objectId).toBe("azureKeyvaultSecretsProvider-object");

      expect(get(out.poolId).properties).toMatchObject({
        osDiskType: "Ephemeral",
        scaleDownMode: "Deallocate",
        upgradeSettings: { maxSurge: "1", drainTimeoutInMinutes: 15 },
        messageOfTheDay: Buffer.from("hello").toString("base64"),
      });
      expect(get(out.windowId).properties.maintenanceWindow).toMatchObject({
        schedule: { weekly: { intervalWeeks: 1, dayOfWeek: "Sunday" } },
        durationHours: 4,
        startTime: "01:00",
        utcOffset: "+00:00",
        notAllowedDates: [{ start: "2026-12-20", end: "2027-01-03" }],
      });
      expect(get(out.bindingId).properties).toMatchObject({ sourceResourceId: VAULT, roles: v1.roles });
      expect(get(out.namespaceId).properties).toMatchObject({
        labels: { team: "a" },
        defaultResourceQuota: { cpuRequest: "1000m", cpuLimit: "2000m", memoryRequest: "1024Mi", memoryLimit: "2048Mi" },
        defaultNetworkPolicy: { ingress: "AllowSameNamespace" },
        adoptionPolicy: "Never",
        deletePolicy: "Delete",
      });
      expect(get(out.snapshotId).properties).toMatchObject({ snapshotType: "NodePool", creationData: { sourceResourceId: out.poolId } });
      expect(out.nodeImage).toBe("img-1");
      expect(out.boundClientId).toBe("bound-client");

      // Unchanged redeploy: no writes, despite Azure's defaults (start date, effective IPs).
      arm.writes.length = 0;
      yield* stack.deploy(program(v1), { force: true });
      expect(writes()).toEqual([]);

      // Update in place.
      arm.writes.length = 0;
      const v2: Version = {
        kv: false,
        mesh: true,
        idle: 20,
        unneeded: "10m",
        surge: "50%",
        scaleDown: "Delete",
        day: "Saturday",
        roles: [...v1.roles, "Microsoft.DataProtection/backupVaults/backup-reader"],
        team: "b",
      };
      const out2 = yield* stack.deploy(program(v2));
      expect(writes().filter((w) => w.startsWith("DELETE"))).toEqual([]);
      expect(out2.clusterId).toBe(out.clusterId);
      const p2 = get(out.clusterId).properties;
      expect(p2.addonProfiles.azureKeyvaultSecretsProvider.enabled).toBe(false);
      expect(p2.addonProfiles.omsagent.enabled).toBe(true);
      expect(p2.serviceMeshProfile).toMatchObject({
        mode: "Istio",
        istio: { revisions: ["asm-1-26"], components: { ingressGateways: [{ mode: "External", enabled: true }, { mode: "Internal", enabled: false }] } },
      });
      expect(p2.networkProfile.loadBalancerProfile.idleTimeoutInMinutes).toBe(20);
      expect(p2.autoScalerProfile["scale-down-unneeded-time"]).toBe("10m");
      expect(get(`${out.clusterId}/agentPools/system`).properties.upgradeSettings.maxSurge).toBe("50%");
      expect(get(out.poolId).properties.scaleDownMode).toBe("Delete");
      expect(get(out.windowId).properties.maintenanceWindow.schedule.weekly.dayOfWeek).toBe("Saturday");
      // Azure's start date is kept on update.
      expect(get(out.windowId).properties.maintenanceWindow.startDate).toBe("2026-12-01");
      expect(get(out.bindingId).properties.roles).toHaveLength(2);
      expect(get(out.namespaceId).properties.labels).toEqual({ team: "b" });
      expect(out2.addonIdentities.keyVaultSecretsProvider).toBeUndefined();

      // And it settles.
      arm.writes.length = 0;
      yield* stack.deploy(program(v2), { force: true });
      expect(writes()).toEqual([]);

      yield* stack.destroy();
      expect([...arm.resources.keys()]).toEqual([]);
    }),
  { timeout: 120_000 },
);
