import type { Extension as SdkExtension, PatchExtension } from "@azure/arm-kubernetesconfiguration-extensions";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import { azure, ensureRegistered, ignoreNotFound, orUndefinedIfNotFound, physicalName, sameName } from "../Arm.ts";
import { armDiff } from "../internal/Diff.ts";
import { listNone } from "../internal/List.ts";
import { reveal } from "../internal/Redaction.ts";
import { secretDigest } from "../internal/SecretDigest.ts";
import type { Providers } from "../Providers.ts";
import { azureDetailed, clusterRef, extensionsClient, retryBusy } from "./Client.ts";

export interface ExtensionProps {
  /**
   * ARM ID of the cluster: an AKS cluster (`cluster.clusterId`) or an Arc
   * connected cluster. Changing it replaces the extension.
   */
  clusterId: string;
  /** Extension name (lowercase letters, digits and `-`). Generated when omitted. Changing it replaces the extension. */
  name?: string;
  /**
   * Extension type, e.g. `microsoft.flux`, `microsoft.dapr`,
   * `microsoft.dataprotection.kubernetes`, `microsoft.azureml.kubernetes`,
   * `microsoft.azure.secretstore`. Changing it replaces the extension.
   */
  extensionType: string;
  /** Release train to take versions from, e.g. `Stable` or `Preview`. @default Azure's default (`Stable`) */
  releaseTrain?: string;
  /**
   * Exact version to install. Pinning a version turns off minor version
   * auto-upgrades. @default the latest version, auto-upgraded
   */
  version?: string;
  /** Upgrade minor versions automatically. Ignored when `version` is pinned. @default true */
  autoUpgradeMinorVersion?: boolean;
  /**
   * `cluster`: one release for the whole cluster, in `namespace`
   * (the release namespace). `namespace`: one release per namespace, in
   * `namespace` (the target namespace). Changing it replaces the extension.
   * @default "cluster"
   */
  scope?: "cluster" | "namespace";
  /**
   * The release namespace (cluster scope) or target namespace (namespace
   * scope). Changing it replaces the extension. @default the extension's own default
   */
  namespace?: string;
  /** Extension settings (Helm values), e.g. `{ "image-automation-controller.enabled": "true" }`. */
  configurationSettings?: Record<string, string>;
  /**
   * Secret settings. Azure never returns them: a change is detected through
   * a keyed digest kept in Alchemy state.
   */
  configurationProtectedSettings?: Record<string, string | Redacted.Redacted<string>>;
  /**
   * Give the extension a system-assigned identity (Arc clusters; on AKS,
   * extensions that need one get an AKS-assigned identity automatically).
   * Changing it replaces the extension. @default false
   */
  identity?: boolean;
  /** Marketplace plan, for Azure Marketplace extensions. Changing it replaces the extension. */
  plan?: { name: string; publisher: string; product: string; promotionCode?: string; version?: string };
}

export interface ExtensionAttributes {
  /** Name of the extension. */
  name: string;
  /** ARM ID of the extension. */
  extensionId: string;
  /** ARM ID of the cluster. */
  clusterId: string;
  /** Extension type. */
  extensionType: string;
  /** Installed version. */
  version: string | undefined;
  /**
   * Object ID of the extension's identity (AKS-assigned or system-assigned),
   * for role assignments such as Backup for AKS's storage access.
   */
  principalId: string;
  /** The settings this resource manages, as last applied. */
  configurationSettings: Record<string, string>;
  /** Keyed digest of the protected settings last applied, to detect changes. */
  protectedSettingsDigest: string | undefined;
}

export interface Extension extends Resource<
  "Azure.KubernetesConfiguration.Extension",
  ExtensionProps,
  ExtensionAttributes,
  never,
  Providers
> {}

/**
 * A cluster extension (`Microsoft.KubernetesConfiguration/extensions`): an
 * Azure-managed add-on installed into an AKS or Arc cluster, such as Flux
 * (GitOps), Dapr, Backup for AKS or Azure Machine Learning.
 *
 * Installing an extension takes a few minutes. Extensions carry no tags:
 * one found under this resource's name on the cluster is treated as its
 * own, and they go with their cluster.
 *
 * ### Installing Extensions
 * **Example:** Flux, for GitOps with `Azure.KubernetesConfiguration.FluxConfiguration`
 * ```typescript
 * const flux = yield* Azure.KubernetesConfiguration.Extension("flux", {
 *   clusterId: cluster.clusterId,
 *   extensionType: "microsoft.flux",
 *   namespace: "flux-system",
 * });
 * ```
 *
 * **Example:** Dapr, pinned to a version
 * ```typescript
 * yield* Azure.KubernetesConfiguration.Extension("dapr", {
 *   clusterId: cluster.clusterId,
 *   extensionType: "microsoft.dapr",
 *   version: "1.15.4",
 *   configurationSettings: { "global.ha.enabled": "false" },
 * });
 * ```
 *
 * @resource
 */
export const Extension = Resource<Extension>("Azure.KubernetesConfiguration.Extension");

const extensionName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 40, lowercase: true });

const getExtension = (clusterId: string, name: string) =>
  Effect.flatMap(extensionsClient, (client) => {
    const c = clusterRef(clusterId);
    return orUndefinedIfNotFound(
      azure("extensions.get", () => client.extensions.get(c.resourceGroup, c.rp, c.type, c.name, name)),
    );
  });

/** Keyed digest of the protected settings, or undefined when there are none. */
export const protectedDigest = (
  id: string,
  settings: Record<string, string | Redacted.Redacted<string>> | undefined,
) => {
  const entries = Object.entries(settings ?? {}).map(([k, v]) => [k, reveal(v)] as const);
  return entries.length === 0 ? undefined : secretDigest(id, JSON.stringify(entries.sort(([a], [b]) => a.localeCompare(b))));
};

const revealAll = (settings: Record<string, string | Redacted.Redacted<string>> | undefined) =>
  settings === undefined ? undefined : Object.fromEntries(Object.entries(settings).map(([k, v]) => [k, reveal(v)]));

const toAttrs = (
  clusterId: string,
  name: string,
  ext: SdkExtension,
  configurationSettings: Record<string, string>,
  protectedSettingsDigest: string | undefined,
): ExtensionAttributes => ({
  name,
  extensionId: ext.id!,
  clusterId,
  extensionType: ext.extensionType ?? "",
  version: ext.currentVersion ?? ext.version,
  principalId: ext.aksAssignedIdentity?.principalId ?? ext.identity?.principalId ?? "",
  configurationSettings,
  protectedSettingsDigest,
});

export const ExtensionProvider = () =>
  Provider.succeed(Extension, {
    stables: ["name", "extensionId", "clusterId", "extensionType", "principalId"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, ["clusterId", "extensionType", "scope", "namespace", "identity", "plan"]);
    }),

    // Extensions carry no tags: nothing for nuke to list. They go with their cluster.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const clusterId = output?.clusterId ?? olds.clusterId;
      const name = output?.name ?? (yield* extensionName(id, olds.name));
      const observed = yield* getExtension(clusterId, name);
      if (observed === undefined) return undefined;
      return toAttrs(
        clusterId,
        name,
        observed,
        output?.configurationSettings ?? olds.configurationSettings ?? {},
        output?.protectedSettingsDigest ?? protectedDigest(id, olds.configurationProtectedSettings),
      );
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.KubernetesConfiguration");
      const client = yield* extensionsClient;
      const { clusterId } = news;
      const c = clusterRef(clusterId);
      const name = news.name ?? output?.name ?? (yield* extensionName(id, undefined));
      const settings = news.configurationSettings ?? {};
      const digest = protectedDigest(id, news.configurationProtectedSettings);
      const autoUpgrade = news.version === undefined ? (news.autoUpgradeMinorVersion ?? true) : false;

      const observed = yield* getExtension(clusterId, name);
      if (observed === undefined) {
        const scope =
          news.scope === "namespace"
            ? { namespace: { targetNamespace: news.namespace } }
            : news.namespace !== undefined
              ? { cluster: { releaseNamespace: news.namespace } }
              : undefined;
        const created = yield* azureDetailed("extensions.create", (options) =>
          client.extensions.create(c.resourceGroup, c.rp, c.type, c.name, name, {
            extensionType: news.extensionType,
            releaseTrain: news.releaseTrain,
            version: news.version,
            autoUpgradeMinorVersion: autoUpgrade,
            scope,
            configurationSettings: settings,
            configurationProtectedSettings: revealAll(news.configurationProtectedSettings),
            ...(news.identity ? { identity: { type: "SystemAssigned" } } : {}),
            ...(news.plan ? { plan: news.plan } : {}),
          }, options),
        ).pipe(retryBusy);
        return toAttrs(clusterId, name, created, settings, digest);
      }

      // Only the settings this resource manages are compared: extensions
      // add their own. Settings it no longer manages are removed (null).
      const observedSettings = observed.configurationSettings ?? {};
      const changed: Record<string, string | null> = {};
      for (const [k, v] of Object.entries(settings)) if (observedSettings[k] !== v) changed[k] = v;
      for (const k of Object.keys(output?.configurationSettings ?? {}))
        if (!(k in settings) && k in observedSettings) changed[k] = null;
      const patch: PatchExtension = {};
      if (Object.keys(changed).length > 0) patch.configurationSettings = changed as Record<string, string>;
      if (digest !== output?.protectedSettingsDigest && digest !== undefined)
        patch.configurationProtectedSettings = revealAll(news.configurationProtectedSettings);
      if ((observed.autoUpgradeMinorVersion ?? true) !== autoUpgrade) patch.autoUpgradeMinorVersion = autoUpgrade;
      if (news.version !== undefined && observed.version !== news.version) patch.version = news.version;
      if (news.releaseTrain !== undefined && !sameName(observed.releaseTrain ?? "stable", news.releaseTrain))
        patch.releaseTrain = news.releaseTrain;
      if (Object.keys(patch).length === 0) return toAttrs(clusterId, name, observed, settings, digest);

      if (patch.autoUpgradeMinorVersion !== undefined || patch.version !== undefined) {
        patch.autoUpgradeMinorVersion = autoUpgrade;
        if (news.version !== undefined) patch.version = news.version;
      }
      const updated = yield* azureDetailed("extensions.update", (options) =>
        client.extensions.update(c.resourceGroup, c.rp, c.type, c.name, name, patch, options),
      ).pipe(retryBusy);
      return toAttrs(clusterId, name, updated, settings, digest);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* extensionsClient;
      const c = clusterRef(output.clusterId);
      yield* ignoreNotFound(
        azure("extensions.delete", () => client.extensions.delete(c.resourceGroup, c.rp, c.type, c.name, output.name)),
      ).pipe(retryBusy);
    }),
  });
