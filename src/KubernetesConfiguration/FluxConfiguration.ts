import type {
  FluxConfiguration as SdkFluxConfiguration,
  KustomizationDefinition,
} from "@azure/arm-kubernetesconfiguration-fluxconfigurations";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import {
  azure,
  ensureRegistered,
  ignoreNotFound,
  orUndefinedIfNotFound,
  physicalName,
  sameName,
} from "../Arm.ts";
import { armDiff } from "../internal/Diff.ts";
import { listNone } from "../internal/List.ts";
import { reveal } from "../internal/Redaction.ts";
import { secretDigest } from "../internal/SecretDigest.ts";
import type { Providers } from "../Providers.ts";
import { azureDetailed, clusterRef, fluxClient, retryBusy } from "./Client.ts";

type Secret = string | Redacted.Redacted<string>;

interface SourceTiming {
  /** How often the source is checked for changes. @default 600 */
  syncIntervalInSeconds?: number;
  /** Timeout of a source fetch. @default 600 */
  timeoutInSeconds?: number;
  /** Name of a Kubernetes secret in the configuration's namespace with the credentials. */
  localAuthRef?: string;
}

export interface FluxGitRepository extends SourceTiming {
  /** `https://`, `http://` or `ssh://` URL of the repository. */
  url: string;
  /** What to check out: one of `branch`, `tag`, `semver` or `commit`. */
  repositoryRef?: { branch?: string; tag?: string; semver?: string; commit?: string };
  /** User name for HTTPS authentication; the key goes in `configurationProtectedSettings.httpsKey`. */
  httpsUser?: string;
  /** Base64 CA certificate for HTTPS. */
  httpsCACert?: string;
  /** Base64 `known_hosts` for SSH. */
  sshKnownHosts?: string;
  /** `Azure`: authenticate to Azure DevOps with the cluster's workload identity. @default "Generic" */
  provider?: "Generic" | "Azure";
}

export interface FluxBucket extends SourceTiming {
  /** S3-compatible endpoint URL. */
  url: string;
  bucketName: string;
  /** Plain HTTP. @default false */
  insecure?: boolean;
  /** Access key ID; the secret key goes in `configurationProtectedSettings.bucketSecretKey`. */
  accessKey?: string;
}

export interface FluxAzureBlob extends SourceTiming {
  /** Blob endpoint of the storage account, e.g. `account.primaryEndpoints.blob`. */
  url: string;
  containerName: string;
  /** Client ID of a managed identity with `Storage Blob Data Reader`. */
  managedIdentityClientId?: string;
  accountKey?: Secret;
  sasToken?: Secret;
}

export interface FluxOciRepository extends SourceTiming {
  /** `oci://` URL of the artifact. */
  url: string;
  /** What to pull: one of `tag`, `semver` or `digest`. */
  repositoryRef?: { tag?: string; semver?: string; digest?: string };
  /** Plain HTTP. @default false */
  insecure?: boolean;
  /** Authenticate with workload identity, as `serviceAccountName`. */
  useWorkloadIdentity?: boolean;
  serviceAccountName?: string;
}

export interface FluxKustomization {
  /** Path in the source to apply. @default the root */
  path?: string;
  /** Names of kustomizations (of this configuration) to apply first. */
  dependsOn?: string[];
  syncIntervalInSeconds?: number;
  timeoutInSeconds?: number;
  retryIntervalInSeconds?: number;
  /** Delete objects removed from the source. @default false */
  prune?: boolean;
  /** Recreate objects that can't be patched. @default false */
  force?: boolean;
  /** Wait for applied objects to become ready. @default true */
  wait?: boolean;
  /** Variables substituted into the manifests (`${name}`). */
  substitute?: Record<string, string>;
  /** ConfigMaps and Secrets to take substitution variables from. */
  substituteFrom?: { kind: "ConfigMap" | "Secret"; name: string; optional?: boolean }[];
}

export interface FluxConfigurationProps {
  /**
   * ARM ID of the cluster. Pass the Flux extension's `clusterId`
   * (`flux.clusterId`), so the configuration is created after the extension
   * and deleted before it. Changing it replaces the configuration.
   */
  clusterId: string;
  /** Configuration name (lowercase letters, digits and `-`). Generated when omitted. Changing it replaces it. */
  name?: string;
  /** Namespace of the Flux objects. Changing it replaces the configuration. @default "default" */
  namespace?: string;
  /** `cluster`: kustomizations may act on the whole cluster. Changing it replaces the configuration. @default "cluster" */
  scope?: "cluster" | "namespace";
  /** A Git repository source. Give exactly one source. */
  gitRepository?: FluxGitRepository;
  /** An S3-compatible bucket source. */
  bucket?: FluxBucket;
  /** An Azure Blob container source. */
  azureBlob?: FluxAzureBlob;
  /** An OCI artifact source. */
  ociRepository?: FluxOciRepository;
  /** Kustomizations to apply from the source, by name. Azure requires their paths to be unique. */
  kustomizations?: Record<string, FluxKustomization>;
  /** Stop reconciling. @default false */
  suspend?: boolean;
  /** Wait for the kustomizations to reconcile before the deploy finishes. @default false */
  waitForReconciliation?: boolean;
  /** ISO 8601 duration to wait for, e.g. `"PT10M"`. */
  reconciliationWaitDuration?: string;
  /**
   * Secret source credentials, e.g. `sshPrivateKey`, `httpsKey`,
   * `bucketSecretKey`. Azure never returns them: changes are detected
   * through a keyed digest kept in Alchemy state.
   */
  configurationProtectedSettings?: Record<string, Secret>;
}

export interface FluxConfigurationAttributes {
  /** Name of the configuration. */
  name: string;
  /** ARM ID of the configuration. */
  fluxConfigurationId: string;
  /** ARM ID of the cluster. */
  clusterId: string;
  /** Namespace of the Flux objects. */
  namespace: string | undefined;
  /** Public key to add as a deploy key, when Flux generated an SSH key. */
  repositoryPublicKey: string | undefined;
  /** Keyed digest of the configuration last applied, to detect changes. */
  specDigest: string;
}

export interface FluxConfiguration extends Resource<
  "Azure.KubernetesConfiguration.FluxConfiguration",
  FluxConfigurationProps,
  FluxConfigurationAttributes,
  never,
  Providers
> {}

/**
 * A GitOps configuration (`Microsoft.KubernetesConfiguration/fluxConfigurations`):
 * Flux v2 keeps the cluster in sync with manifests from a Git repository,
 * bucket, Azure Blob container or OCI artifact.
 *
 * Needs the `microsoft.flux` extension (`Azure.KubernetesConfiguration.Extension`).
 * Pass the extension's `clusterId` as `clusterId`, so the configuration is
 * created after it and deleted before it.
 *
 * ### GitOps
 * **Example:** Sync a public repository
 * ```typescript
 * const flux = yield* Azure.KubernetesConfiguration.Extension("flux", {
 *   clusterId: cluster.clusterId,
 *   extensionType: "microsoft.flux",
 * });
 * yield* Azure.KubernetesConfiguration.FluxConfiguration("apps", {
 *   clusterId: flux.clusterId,
 *   namespace: "apps",
 *   gitRepository: { url: "https://github.com/org/gitops", repositoryRef: { branch: "main" } },
 *   kustomizations: { apps: { path: "./apps/prod", prune: true } },
 * });
 * ```
 *
 * **Example:** Private repository over SSH
 * ```typescript
 * yield* Azure.KubernetesConfiguration.FluxConfiguration("infra", {
 *   clusterId: flux.clusterId,
 *   gitRepository: { url: "ssh://git@github.com/org/infra", repositoryRef: { branch: "main" } },
 *   kustomizations: { infra: { path: "./clusters/prod" } },
 *   configurationProtectedSettings: { sshPrivateKey: deployKeyBase64 },
 * });
 * ```
 *
 * @resource
 */
export const FluxConfiguration = Resource<FluxConfiguration>("Azure.KubernetesConfiguration.FluxConfiguration");

const configName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 30, lowercase: true });

const getConfig = (clusterId: string, name: string) =>
  Effect.flatMap(fluxClient, (client) => {
    const c = clusterRef(clusterId);
    return orUndefinedIfNotFound(
      azure("fluxConfigurations.get", () => client.fluxConfigurations.get(c.resourceGroup, c.rp, c.type, c.name, name)),
    );
  });

const sourceKind = (news: FluxConfigurationProps) =>
  news.ociRepository
    ? "OCIRepository"
    : news.azureBlob
      ? "AzureBlob"
      : news.bucket
        ? "Bucket"
        : "GitRepository";

/** The request body for the props, secrets revealed. */
export const desiredFlux = (news: FluxConfigurationProps): SdkFluxConfiguration => {
  const blob = news.azureBlob;
  const kustomizations = Object.fromEntries(
    Object.entries(news.kustomizations ?? {}).map(([name, k]): [string, KustomizationDefinition] => [
      name,
      {
        path: k.path,
        dependsOn: k.dependsOn,
        syncIntervalInSeconds: k.syncIntervalInSeconds,
        timeoutInSeconds: k.timeoutInSeconds,
        retryIntervalInSeconds: k.retryIntervalInSeconds,
        prune: k.prune,
        force: k.force,
        wait: k.wait,
        ...(k.substitute || k.substituteFrom ? { postBuild: { substitute: k.substitute, substituteFrom: k.substituteFrom } } : {}),
      },
    ]),
  );
  return {
    scope: news.scope ?? "cluster",
    namespace: news.namespace,
    sourceKind: sourceKind(news),
    suspend: news.suspend ?? false,
    gitRepository: news.gitRepository,
    bucket: news.bucket,
    azureBlob: blob && {
      url: blob.url,
      containerName: blob.containerName,
      syncIntervalInSeconds: blob.syncIntervalInSeconds,
      timeoutInSeconds: blob.timeoutInSeconds,
      localAuthRef: blob.localAuthRef,
      accountKey: blob.accountKey === undefined ? undefined : reveal(blob.accountKey),
      sasToken: blob.sasToken === undefined ? undefined : reveal(blob.sasToken),
      ...(blob.managedIdentityClientId ? { managedIdentity: { clientId: blob.managedIdentityClientId } } : {}),
    },
    ociRepository: news.ociRepository,
    kustomizations,
    waitForReconciliation: news.waitForReconciliation,
    reconciliationWaitDuration: news.reconciliationWaitDuration,
    configurationProtectedSettings:
      news.configurationProtectedSettings === undefined
        ? undefined
        : Object.fromEntries(Object.entries(news.configurationProtectedSettings).map(([k, v]) => [k, reveal(v)])),
  };
};

/** Keyed digest of the whole desired configuration, secrets included. */
const specDigest = (id: string, desired: SdkFluxConfiguration) =>
  secretDigest(
    id,
    JSON.stringify(desired, (_, value) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
        : value,
    ),
  );

/** What drift is checked on: the source, the kustomizations and suspension. */
const sourceUrl = (c: SdkFluxConfiguration) =>
  (c.gitRepository ?? c.bucket ?? c.azureBlob ?? c.ociRepository)?.url ?? "";

export const fluxDrifted = (observed: SdkFluxConfiguration, desired: SdkFluxConfiguration) =>
  (observed.suspend ?? false) !== desired.suspend ||
  !sameName(observed.sourceKind ?? "", desired.sourceKind ?? "") ||
  sourceUrl(observed) !== sourceUrl(desired) ||
  JSON.stringify(Object.keys(observed.kustomizations ?? {}).sort()) !==
    JSON.stringify(Object.keys(desired.kustomizations ?? {}).sort()) ||
  Object.entries(desired.kustomizations ?? {}).some(
    ([name, k]) => (observed.kustomizations?.[name]?.path ?? "") !== (k.path ?? ""),
  );

const toAttrs = (clusterId: string, name: string, config: SdkFluxConfiguration, digest: string): FluxConfigurationAttributes => ({
  name,
  fluxConfigurationId: config.id!,
  clusterId,
  namespace: config.namespace,
  repositoryPublicKey: config.repositoryPublicKey || undefined,
  specDigest: digest,
});

export const FluxConfigurationProvider = () =>
  Provider.succeed(FluxConfiguration, {
    stables: ["name", "fluxConfigurationId", "clusterId", "namespace"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, ["clusterId", "namespace", "scope"]);
    }),

    // Flux configurations carry no tags: nothing for nuke to list. They go with their cluster.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const clusterId = output?.clusterId ?? olds.clusterId;
      const name = output?.name ?? (yield* configName(id, olds.name));
      const observed = yield* getConfig(clusterId, name);
      if (observed === undefined) return undefined;
      return toAttrs(clusterId, name, observed, output?.specDigest ?? specDigest(id, desiredFlux(olds)));
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.KubernetesConfiguration");
      const client = yield* fluxClient;
      const { clusterId } = news;
      const c = clusterRef(clusterId);
      const name = news.name ?? output?.name ?? (yield* configName(id, undefined));
      const desired = desiredFlux(news);
      const digest = specDigest(id, desired);

      const observed = yield* getConfig(clusterId, name);
      if (observed !== undefined && output?.specDigest === digest && !fluxDrifted(observed, desired)) {
        return toAttrs(clusterId, name, observed, digest);
      }
      // A PUT replaces the whole configuration: removed kustomizations go.
      const config = yield* azureDetailed("fluxConfigurations.createOrUpdate", (options) =>
        client.fluxConfigurations.createOrUpdate(c.resourceGroup, c.rp, c.type, c.name, name, desired, options),
      ).pipe(retryBusy);
      return toAttrs(clusterId, name, config, digest);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* fluxClient;
      const c = clusterRef(output.clusterId);
      yield* ignoreNotFound(
        azure("fluxConfigurations.delete", () =>
          client.fluxConfigurations.delete(c.resourceGroup, c.rp, c.type, c.name, output.name),
        ),
      ).pipe(retryBusy);
    }),
  });
