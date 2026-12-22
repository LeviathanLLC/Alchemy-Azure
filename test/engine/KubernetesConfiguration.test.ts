/**
 * Cluster extensions and Flux GitOps configurations through the real Alchemy
 * engine and the official `@azure/arm-kubernetesconfiguration-*` clients,
 * against the in-memory fake ARM.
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
    const p = body.properties;
    if (/microsoft\.kubernetesconfiguration\/extensions\/[^/]+$/.test(lower)) {
      // Azure never returns protected settings, and a null setting is removed.
      delete p.configurationProtectedSettings;
      for (const [k, v] of Object.entries(p.configurationSettings ?? {})) if (v === null) delete p.configurationSettings[k];
      // Extensions add settings of their own.
      p.configurationSettings = { "azure.cluster.type": "managedclusters", ...p.configurationSettings };
      p.currentVersion = p.version ?? "1.15.4";
      p.releaseTrain ??= "Stable";
      p.aksAssignedIdentity = { type: "SystemAssigned", principalId: "33333333-3333-4333-8333-333333333333" };
    } else if (/microsoft\.kubernetesconfiguration\/fluxconfigurations\/[^/]+$/.test(lower)) {
      delete p.configurationProtectedSettings;
      p.namespace ??= "default";
      p.complianceState = "Compliant";
    } else if (/microsoft\.containerservice\/managedclusters\/[^/]+$/.test(lower)) {
      p.fqdn = `${p.dnsPrefix}-abc123.hcp.eastus.azmk8s.io`;
      p.currentKubernetesVersion = p.kubernetesVersion ?? "1.33.2";
      p.kubernetesVersion ??= "1.33";
      p.nodeResourceGroup ??= `MC_${body.name}`;
      if (p.oidcIssuerProfile?.enabled) p.oidcIssuerProfile.issuerURL = `https://eastus.oic.prod-aks.azure.com/t/${body.name}/`;
      p.identityProfile ??= {
        kubeletidentity: { objectId: "11111111-1111-4111-8111-111111111111", clientId: "c", resourceId: "/x" },
      };
      if (body.identity?.type === "SystemAssigned") body.identity.principalId ??= "22222222-2222-4222-8222-222222222222";
    }
  },
  handle: ({ method, path }, resources) => {
    const key = path.toLowerCase();
    if (method === "POST" && key.endsWith("/listclusterusercredential")) {
      return Response.json({
        kubeconfigs: [{ name: "clusterUser", value: Buffer.from(KUBECONFIG).toString("base64") }],
      });
    }
    // A Flux configuration PUT replaces the whole configuration, as in Azure.
    if (method === "PUT" && /microsoft\.kubernetesconfiguration\/fluxconfigurations\/[^/]+$/.test(key)) resources.delete(key);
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
  daprSettings: Record<string, string>;
  daprSecret: string;
  daprNamespace: string;
  kustomizations: Record<string, { path: string; prune?: boolean }>;
  branch: string;
}

const program = (v: Version) =>
  Effect.gen(function* () {
    const group = yield* Azure.Resources.ResourceGroup("rg");
    const resourceGroup = group.resourceGroupName;
    const cluster = yield* Azure.ContainerService.ManagedCluster("aks", { resourceGroup });
    const flux = yield* Azure.KubernetesConfiguration.Extension("flux", {
      clusterId: cluster.clusterId,
      extensionType: "microsoft.flux",
      namespace: "flux-system",
    });
    const dapr = yield* Azure.KubernetesConfiguration.Extension("dapr", {
      clusterId: cluster.clusterId,
      extensionType: "microsoft.dapr",
      version: "1.15.4",
      namespace: v.daprNamespace,
      configurationSettings: v.daprSettings,
      configurationProtectedSettings: { token: Redacted.make(v.daprSecret) },
    });
    const gitops = yield* Azure.KubernetesConfiguration.FluxConfiguration("apps", {
      clusterId: flux.clusterId,
      namespace: "apps",
      gitRepository: { url: "https://github.com/stefanprodan/podinfo", repositoryRef: { branch: v.branch } },
      kustomizations: v.kustomizations,
      configurationProtectedSettings: { httpsKey: Redacted.make("pat") },
    });
    return {
      fluxId: flux.extensionId,
      fluxPrincipal: flux.principalId,
      daprId: dapr.extensionId,
      daprVersion: dapr.version,
      gitopsId: gitops.fluxConfigurationId,
    };
  });

const get = (id: string) => arm.resources.get(id.toLowerCase());
const writesExceptCredentials = () => arm.writes.filter((w) => !w.toLowerCase().includes("listclusterusercredential"));

test.provider(
  "cluster extensions and Flux configuration lifecycle",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      // Create.
      const v1: Version = {
        daprSettings: { "global.ha.enabled": "false", "global.logAsJson": "true" },
        daprSecret: "s1",
        daprNamespace: "dapr-system",
        kustomizations: { infra: { path: "./kustomize" }, apps: { path: "./deploy/webapp" } },
        branch: "master",
      };
      const out = yield* stack.deploy(program(v1));
      expect(out.fluxId).toContain("/providers/Microsoft.KubernetesConfiguration/extensions/");
      expect(out.fluxPrincipal).toBe("33333333-3333-4333-8333-333333333333");
      expect(out.daprVersion).toBe("1.15.4");
      const flux = get(out.fluxId);
      expect(flux.properties).toMatchObject({
        extensionType: "microsoft.flux",
        autoUpgradeMinorVersion: true,
        scope: { cluster: { releaseNamespace: "flux-system" } },
      });
      const dapr = get(out.daprId);
      expect(dapr.properties).toMatchObject({ version: "1.15.4", autoUpgradeMinorVersion: false });
      expect(dapr.properties.configurationSettings["global.ha.enabled"]).toBe("false");
      const gitops = get(out.gitopsId);
      expect(gitops.properties).toMatchObject({
        scope: "cluster",
        namespace: "apps",
        sourceKind: "GitRepository",
        gitRepository: { url: "https://github.com/stefanprodan/podinfo", repositoryRef: { branch: "master" } },
      });
      expect(Object.keys(gitops.properties.kustomizations).sort()).toEqual(["apps", "infra"]);

      // Unchanged redeploy: no writes.
      arm.writes.length = 0;
      yield* stack.deploy(program(v1), { force: true });
      expect(writesExceptCredentials()).toEqual([]);

      // Update in place: a setting changed and one removed, the secret
      // rotated, a kustomization removed and the branch changed.
      arm.writes.length = 0;
      const v2: Version = {
        ...v1,
        daprSettings: { "global.ha.enabled": "true" },
        daprSecret: "s2",
        kustomizations: { infra: { path: "./kustomize", prune: true } },
        branch: "main",
      };
      const out2 = yield* stack.deploy(program(v2));
      expect(out2.daprId).toBe(out.daprId);
      expect(writesExceptCredentials().filter((w) => w.startsWith("DELETE"))).toEqual([]);
      expect(writesExceptCredentials().filter((w) => w.startsWith("PATCH"))).toHaveLength(1);
      const dapr2 = get(out.daprId).properties.configurationSettings;
      expect(dapr2["global.ha.enabled"]).toBe("true");
      expect("global.logAsJson" in dapr2).toBe(false);
      const gitops2 = get(out.gitopsId).properties;
      expect(Object.keys(gitops2.kustomizations)).toEqual(["infra"]);
      expect(gitops2.gitRepository.repositoryRef.branch).toBe("main");

      // And it settles.
      arm.writes.length = 0;
      yield* stack.deploy(program(v2), { force: true });
      expect(writesExceptCredentials()).toEqual([]);

      // Replace: a new release namespace reinstalls the extension.
      arm.writes.length = 0;
      const out3 = yield* stack.deploy(program({ ...v2, daprNamespace: "dapr" }));
      expect(out3.daprId).not.toBe(out.daprId);
      expect(get(out.daprId)).toBeUndefined();
      expect(get(out3.daprId).properties.scope).toEqual({ cluster: { releaseNamespace: "dapr" } });

      yield* stack.destroy();
      expect([...arm.resources.keys()]).toEqual([]);
    }),
  { timeout: 120_000 },
);
