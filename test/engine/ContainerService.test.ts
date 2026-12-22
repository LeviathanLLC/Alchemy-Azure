/**
 * AKS, ACR and workload identity lifecycle through the real Alchemy engine
 * and the official `@azure/arm-containerservice`, `@azure/arm-containerregistry`
 * and `@azure/arm-msi` clients, against the in-memory fake ARM.
 */
import * as Test from "@alchemy.run/test/Bun";
import { afterAll, expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Azure from "../../src/index.ts";
import { startFakeArm } from "../support/FakeArm.ts";

const KUBECONFIG = "apiVersion: v1\nkind: Config\nclusters: []\n";

const arm = startFakeArm({
  enrich: (path, body) => {
    const lower = path.toLowerCase();
    if (/microsoft\.containerservice\/managedclusters\/[^/]+$/.test(lower)) {
      const p = body.properties;
      p.fqdn = `${p.dnsPrefix}-abc123.hcp.eastus.azmk8s.io`;
      p.currentKubernetesVersion = p.kubernetesVersion ?? "1.33.2";
      p.kubernetesVersion ??= "1.33";
      p.nodeResourceGroup ??= `MC_${body.name}`;
      if (p.oidcIssuerProfile?.enabled) p.oidcIssuerProfile.issuerURL = `https://eastus.oic.prod-aks.azure.com/t/${body.name}/`;
      p.identityProfile ??= {
        kubeletidentity: { objectId: "11111111-1111-4111-8111-111111111111", clientId: "c", resourceId: "/x" },
      };
      if (body.identity?.type === "SystemAssigned") body.identity.principalId ??= "22222222-2222-4222-8222-222222222222";
    } else if (/microsoft\.containerregistry\/registries\/[^/]+$/.test(lower)) {
      body.properties.loginServer = `${body.name}.azurecr.io`;
    }
  },
  handle: ({ method, path, body }, resources) => {
    const key = path.toLowerCase();
    if (method === "POST" && key.endsWith("/listclusterusercredential")) {
      return Response.json({
        kubeconfigs: [{ name: "clusterUser", value: Buffer.from(KUBECONFIG).toString("base64") }],
      });
    }
    // A pool PUT also changes the cluster's view of its pools, as in AKS.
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
      Azure.fromCredential(arm.credential, {
        subscriptionId: arm.subscriptionId,
        resourceManagerEndpoint: arm.url,
      }),
    ),
  ),
});

const program = (opts: { tier: "Free" | "Standard"; systemCount: number; poolMax: number; subject: string }) =>
  Effect.gen(function* () {
    const group = yield* Azure.Resources.ResourceGroup("rg");
    const resourceGroup = group.resourceGroupName;
    const registry = yield* Azure.ContainerRegistry.Registry("acr", { resourceGroup });
    const cluster = yield* Azure.ContainerService.ManagedCluster("aks", {
      resourceGroup,
      tier: opts.tier,
      systemPool: { count: opts.systemCount },
    });
    const pool = yield* Azure.ContainerService.AgentPool("work", {
      resourceGroup,
      cluster: cluster.clusterName,
      minCount: 0,
      maxCount: opts.poolMax,
      nodeLabels: { workload: "batch" },
    });
    yield* Azure.Authorization.RoleAssignment("acr-pull", {
      scope: registry.registryId,
      roleDefinitionId: Azure.Authorization.BuiltInRole.AcrPull,
      principalId: cluster.kubeletIdentity.objectId,
      principalType: "ServicePrincipal",
    });
    const identity = yield* Azure.ManagedIdentity.UserAssignedIdentity("api", { resourceGroup });
    const fic = yield* Azure.ManagedIdentity.FederatedIdentityCredential("api-sa", {
      resourceGroup,
      identityName: identity.name,
      issuer: cluster.oidcIssuerUrl,
      subject: opts.subject,
    });
    return {
      clusterId: cluster.clusterId,
      fqdn: cluster.fqdn,
      oidc: cluster.oidcIssuerUrl,
      kubeConfig: cluster.kubeConfig,
      loginServer: registry.loginServer,
      poolId: pool.agentPoolId,
      ficId: fic.credentialId,
    };
  });

const get = (id: string) => arm.resources.get(id.toLowerCase());
const writesExceptCredentials = () => arm.writes.filter((w) => !w.toLowerCase().includes("listclusterusercredential"));

test.provider(
  "AKS cluster, node pool, registry and workload identity lifecycle",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      // Create.
      const v1 = { tier: "Free" as const, systemCount: 1, poolMax: 3, subject: "system:serviceaccount:default:api" };
      const out = yield* stack.deploy(program(v1));
      const cluster = get(out.clusterId);
      expect(cluster.properties.oidcIssuerProfile.enabled).toBe(true);
      expect(cluster.properties.securityProfile.workloadIdentity.enabled).toBe(true);
      expect(cluster.properties.networkProfile).toMatchObject({
        networkPlugin: "azure",
        networkPluginMode: "overlay",
        networkDataplane: "cilium",
        networkPolicy: "cilium",
      });
      expect(cluster.properties.agentPoolProfiles[0]).toMatchObject({ name: "system", mode: "System", count: 1 });
      expect(cluster.identity.type).toBe("SystemAssigned");
      expect(out.fqdn).toContain(".azmk8s.io");
      expect(Redacted.value(out.kubeConfig as Redacted.Redacted<string>)).toBe(KUBECONFIG);
      expect(out.loginServer).toMatch(/^[a-z][a-z0-9]+\.azurecr\.io$/);
      const pool = get(out.poolId);
      expect(pool.properties).toMatchObject({ enableAutoScaling: true, minCount: 0, maxCount: 3, mode: "User" });
      const fic = get(out.ficId);
      expect(fic.properties.issuer).toBe(out.oidc);
      expect(fic.properties.audiences).toEqual(["api://AzureADTokenExchange"]);

      // Unchanged redeploy: no writes.
      arm.writes.length = 0;
      yield* stack.deploy(program(v1), { force: true });
      expect(writesExceptCredentials()).toEqual([]);

      // Update in place: tier, system pool scale, user pool scale, FIC subject.
      arm.writes.length = 0;
      const v2 = { tier: "Standard" as const, systemCount: 2, poolMax: 5, subject: "system:serviceaccount:prod:api" };
      const out2 = yield* stack.deploy(program(v2));
      expect(out2.clusterId).toBe(out.clusterId);
      expect(writesExceptCredentials().filter((w) => w.startsWith("DELETE"))).toEqual([]);
      expect(get(out.clusterId).sku.tier).toBe("Standard");
      expect(get(`${out.clusterId}/agentPools/system`).properties.count).toBe(2);
      expect(get(out.poolId).properties.maxCount).toBe(5);
      expect(get(out.ficId).properties.subject).toBe("system:serviceaccount:prod:api");

      // And it settles: another identical deploy writes nothing.
      arm.writes.length = 0;
      yield* stack.deploy(program(v2), { force: true });
      expect(writesExceptCredentials()).toEqual([]);

      yield* stack.destroy();
      expect([...arm.resources.keys()]).toEqual([]);
    }),
  { timeout: 120_000 },
);
