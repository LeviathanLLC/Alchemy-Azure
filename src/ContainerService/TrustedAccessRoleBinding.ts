import type { TrustedAccessRoleBinding as SdkBinding } from "@azure/arm-containerservice";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, orUndefinedIfNotFound, physicalName, sameName } from "../Arm.ts";
import { armDiff } from "../internal/Diff.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { retryBusy } from "./AgentPool.ts";
import { containerServiceClient } from "./Client.ts";

export interface TrustedAccessRoleBindingProps {
  /** Resource group of the cluster. Changing it replaces the binding. */
  resourceGroup: string;
  /** Name of the cluster. Changing it replaces the binding. */
  cluster: string;
  /** Binding name: 1-24 letters, digits and hyphens. Generated when omitted. Changing it replaces the binding. */
  name?: string;
  /** ARM ID of the Azure resource granted access, e.g. a backup vault or an Azure ML workspace. Changing it replaces the binding. */
  sourceResourceId: string;
  /**
   * Trusted access roles, `<source resource type>/<role>`, e.g.
   * `["Microsoft.DataProtection/backupVaults/backup-operator"]` or
   * `["Microsoft.MachineLearningServices/workspaces/mlworkload"]`.
   */
  roles: string[];
}

export interface TrustedAccessRoleBindingAttributes {
  /** Name of the binding. */
  name: string;
  /** ARM ID of the binding. */
  bindingId: string;
  /** Name of the cluster. */
  cluster: string;
  /** Resource group of the cluster. */
  resourceGroup: string;
  /** ARM ID of the resource granted access. */
  sourceResourceId: string;
}

export interface TrustedAccessRoleBinding extends Resource<
  "Azure.ContainerService.TrustedAccessRoleBinding",
  TrustedAccessRoleBindingProps,
  TrustedAccessRoleBindingAttributes,
  never,
  Providers
> {}

/**
 * A trusted access role binding
 * (`Microsoft.ContainerService/managedClusters/trustedAccessRoleBindings`):
 * lets an Azure service's resource reach the cluster's API server with a
 * Kubernetes role, without opening the API server's network or handing out
 * a kubeconfig. Backup for AKS and Azure Machine Learning use it.
 *
 * ### Granting Access
 * **Example:** Let a backup vault back the cluster up
 * ```typescript
 * yield* Azure.ContainerService.TrustedAccessRoleBinding("backup", {
 *   resourceGroup: cluster.resourceGroup,
 *   cluster: cluster.clusterName,
 *   sourceResourceId: vault.vaultId,
 *   roles: ["Microsoft.DataProtection/backupVaults/backup-operator"],
 * });
 * ```
 *
 * @resource
 */
export const TrustedAccessRoleBinding = Resource<TrustedAccessRoleBinding>(
  "Azure.ContainerService.TrustedAccessRoleBinding",
);

const bindingName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 24, suffixLength: 6 });

const getBinding = (resourceGroup: string, cluster: string, name: string) =>
  Effect.flatMap(containerServiceClient, (client) =>
    orUndefinedIfNotFound(
      azure("trustedAccessRoleBindings.get", () => client.trustedAccessRoleBindings.get(resourceGroup, cluster, name)),
    ),
  );

const rolesView = (roles: string[] | undefined) => JSON.stringify([...(roles ?? [])].map((r) => r.toLowerCase()).sort());

const toAttrs = (resourceGroup: string, cluster: string, name: string, b: SdkBinding): TrustedAccessRoleBindingAttributes => ({
  name,
  bindingId: b.id!,
  cluster,
  resourceGroup,
  sourceResourceId: b.sourceResourceId,
});

export const TrustedAccessRoleBindingProvider = () =>
  Provider.succeed(TrustedAccessRoleBinding, {
    stables: ["name", "bindingId", "cluster", "resourceGroup", "sourceResourceId"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      const replace = armDiff(news, output, olds, ["cluster"]);
      if (replace !== undefined || output === undefined) return replace;
      const source = (news as { sourceResourceId?: unknown }).sourceResourceId;
      if (source !== undefined && (!isResolved(source) || !sameName(source as string, output.sourceResourceId)))
        return { action: "replace", deleteFirst: typeof (news as { name?: unknown }).name === "string" } as const;
      return undefined;
    }),

    // Untagged child of the cluster, deleted with it: nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const cluster = output?.cluster ?? olds.cluster;
      const name = output?.name ?? (yield* bindingName(id, olds.name));
      const observed = yield* getBinding(resourceGroup, cluster, name);
      return observed === undefined ? undefined : toAttrs(resourceGroup, cluster, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* containerServiceClient;
      const { resourceGroup, cluster } = news;
      const name = news.name ?? output?.name ?? (yield* bindingName(id, undefined));
      const observed = yield* getBinding(resourceGroup, cluster, name);
      if (observed !== undefined && rolesView(observed.roles) === rolesView(news.roles)) {
        return toAttrs(resourceGroup, cluster, name, observed);
      }
      const binding = yield* azure("trustedAccessRoleBindings.createOrUpdate", () =>
        client.trustedAccessRoleBindings.createOrUpdate(resourceGroup, cluster, name, {
          sourceResourceId: news.sourceResourceId,
          roles: news.roles,
        }),
      ).pipe(retryBusy);
      return toAttrs(resourceGroup, cluster, name, binding);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* containerServiceClient;
      yield* ignoreNotFound(
        azure("trustedAccessRoleBindings.delete", () =>
          client.trustedAccessRoleBindings.delete(output.resourceGroup, output.cluster, output.name),
        ),
      ).pipe(retryBusy);
    }),
  });
