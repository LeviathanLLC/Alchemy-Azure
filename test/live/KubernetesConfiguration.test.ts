/**
 * Live: the Flux cluster extension and a GitOps configuration syncing
 * podinfo from GitHub, on a minimal two-node AKS cluster. Deploys, redeploys
 * with zero writes, updates the extension's settings (one added, one
 * removed) and the configuration's kustomizations in place, redeploys with
 * zero writes again, then destroys. Costs a few cents (two B2s nodes for
 * about half an hour, Free tier control plane).
 *
 *   AZURE_TOKEN_CREDENTIALS=AzureCliCredential ALCHEMY_AZURE_LIVE=1 \
 *   AZURE_SUBSCRIPTION_ID=... AZURE_LOCATION=eastus2 \
 *   bun test test/live/KubernetesConfiguration.test.ts --timeout 9000000
 */
import { ExtensionsClient } from "@azure/arm-kubernetesconfiguration-extensions";
import { FluxConfigurationClient } from "@azure/arm-kubernetesconfiguration-fluxconfigurations";
import { expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Azure from "../../src/index.ts";
import { credential, enabled, groupExists, subscriptionId, test, writes } from "../support/Live.ts";

interface Version {
  fluxSettings: Record<string, string>;
  kustomizations: Record<string, Azure.KubernetesConfiguration.FluxKustomization>;
}

const program = (v: Version) =>
  Effect.gen(function* () {
    const group = yield* Azure.Resources.ResourceGroup("rg");
    const resourceGroup = group.resourceGroupName;
    const cluster = yield* Azure.ContainerService.ManagedCluster("aks", {
      resourceGroup,
      // Two small nodes: a Helm upgrade of the extension needs room for surge pods.
      systemPool: { vmSize: "Standard_B2s", count: 2 },
      autoUpgrade: { channel: "none" },
    });
    const flux = yield* Azure.KubernetesConfiguration.Extension("flux", {
      clusterId: cluster.clusterId,
      extensionType: "microsoft.flux",
      namespace: "flux-system",
      configurationSettings: v.fluxSettings,
    });
    const gitops = yield* Azure.KubernetesConfiguration.FluxConfiguration("podinfo", {
      clusterId: flux.clusterId,
      namespace: "podinfo",
      gitRepository: {
        url: "https://github.com/stefanprodan/podinfo",
        repositoryRef: { branch: "master" },
        syncIntervalInSeconds: 600,
      },
      kustomizations: v.kustomizations,
    });
    return {
      resourceGroup,
      fluxName: flux.name,
      clusterId: cluster.clusterId,
      clusterName: cluster.clusterName,
      fluxVersion: flux.version,
      gitopsName: gitops.name,
    };
  });

const extensions = new ExtensionsClient(credential, subscriptionId);
const fluxConfigs = new FluxConfigurationClient(credential, subscriptionId);

test.provider.skipIf(!enabled)("kubernetes configuration: flux extension and GitOps configuration", (stack) =>
  Effect.gen(function* () {
    yield* stack.destroy();

    const v1: Version = {
      fluxSettings: { "multiTenancy.enforce": "false" },
      kustomizations: { app: { path: "./kustomize", prune: true } },
    };
    const out = yield* stack.deploy(program(v1));
    expect(out.fluxVersion).toBeString();
    const ext = yield* Effect.promise(() =>
      extensions.extensions.get(out.resourceGroup, "Microsoft.ContainerService", "managedClusters", out.clusterName, out.fluxName),
    );
    expect(ext.provisioningState).toBe("Succeeded");
    expect(ext.configurationSettings?.["multiTenancy.enforce"]).toBe("false");
    const config = yield* Effect.promise(() =>
      fluxConfigs.fluxConfigurations.get(out.resourceGroup, "Microsoft.ContainerService", "managedClusters", out.clusterName, out.gitopsName),
    );
    expect(config.provisioningState).toBe("Succeeded");
    expect(Object.keys(config.kustomizations ?? {})).toEqual(["app"]);

    // Forced redeploy: nothing to change.
    writes.length = 0;
    yield* stack.deploy(program(v1), { force: true });
    expect(writes).toEqual([]);

    // Update in place: one setting removed, one added; a kustomization added.
    const v2: Version = {
      fluxSettings: { "helm-controller.detectDrift": "true" },
      kustomizations: { app: { path: "./kustomize", prune: true }, extra: { path: "./deploy/webapp", prune: false, wait: false } },
    };
    writes.length = 0;
    yield* stack.deploy(program(v2));
    expect(writes.filter((w) => w.startsWith("DELETE"))).toEqual([]);
    const ext2 = yield* Effect.promise(() =>
      extensions.extensions.get(out.resourceGroup, "Microsoft.ContainerService", "managedClusters", out.clusterName, out.fluxName),
    );
    expect(ext2.configurationSettings?.["helm-controller.detectDrift"]).toBe("true");
    expect(ext2.configurationSettings?.["multiTenancy.enforce"]).toBeUndefined();
    const config2 = yield* Effect.promise(() =>
      fluxConfigs.fluxConfigurations.get(out.resourceGroup, "Microsoft.ContainerService", "managedClusters", out.clusterName, out.gitopsName),
    );
    expect(Object.keys(config2.kustomizations ?? {}).sort()).toEqual(["app", "extra"]);

    writes.length = 0;
    yield* stack.deploy(program(v2), { force: true });
    expect(writes).toEqual([]);

    yield* stack.destroy();
    expect(yield* groupExists(out.resourceGroup)).toBe(false);
  }).pipe(Effect.onError(() => stack.destroy().pipe(Effect.ignore))),
);
