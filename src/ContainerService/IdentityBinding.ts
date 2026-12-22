import type { IdentityBinding as SdkIdentityBinding } from "@azure/arm-containerservice";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, orUndefinedIfNotFound, physicalName } from "../Arm.ts";
import { armDiff } from "../internal/Diff.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { retryBusy } from "./AgentPool.ts";
import { containerServiceClient } from "./Client.ts";

export interface IdentityBindingProps {
  /** Resource group of the cluster. Changing it replaces the binding. */
  resourceGroup: string;
  /** Name of the cluster. Changing it replaces the binding. */
  cluster: string;
  /** Name of the binding. Generated when omitted. Changing it replaces the binding. */
  name?: string;
  /** ARM ID of the user-assigned managed identity to bind. Changing it replaces the binding. */
  managedIdentityId: string;
}

export interface IdentityBindingAttributes {
  /** Name of the binding. */
  name: string;
  /** ARM ID of the binding. */
  identityBindingId: string;
  /** Name of the cluster. */
  cluster: string;
  /** Resource group of the cluster. */
  resourceGroup: string;
  /** ARM ID of the bound managed identity. */
  managedIdentityId: string;
  /** Client ID of the bound managed identity. */
  clientId: string | undefined;
  /** Object ID of the bound managed identity. */
  objectId: string | undefined;
  /** OIDC issuer AKS federates the identity with. */
  oidcIssuerUrl: string | undefined;
}

export interface IdentityBinding extends Resource<
  "Azure.ContainerService.IdentityBinding",
  IdentityBindingProps,
  IdentityBindingAttributes,
  never,
  Providers
> {}

/**
 * An identity binding (`Microsoft.ContainerService/managedClusters/identityBindings`):
 * lets workloads in the cluster use a managed identity through workload
 * identity without a federated identity credential per service account.
 * AKS manages one federated credential for the binding, which avoids the
 * limit of 20 federated credentials per identity when many clusters or
 * namespaces share it. Which service accounts may use the identity is then
 * controlled with Kubernetes RBAC in the cluster.
 *
 * Preview: the subscription needs the `Microsoft.ContainerService/IdentityBindingPreview`
 * feature registered (`az feature register --namespace Microsoft.ContainerService
 * --name IdentityBindingPreview`); without it Azure answers 400 with no detail.
 *
 * ### Binding an Identity
 * **Example:** Bind a shared identity to a cluster
 * ```typescript
 * yield* Azure.ContainerService.IdentityBinding("shared", {
 *   resourceGroup: cluster.resourceGroup,
 *   cluster: cluster.clusterName,
 *   managedIdentityId: identity.identityId,
 * });
 * ```
 *
 * @resource
 */
export const IdentityBinding = Resource<IdentityBinding>("Azure.ContainerService.IdentityBinding");

const bindingName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 63, suffixLength: 6 });

const getBinding = (resourceGroup: string, cluster: string, name: string) =>
  Effect.flatMap(containerServiceClient, (client) =>
    orUndefinedIfNotFound(azure("identityBindings.get", () => client.identityBindings.get(resourceGroup, cluster, name))),
  );

const toAttrs = (resourceGroup: string, cluster: string, name: string, b: SdkIdentityBinding): IdentityBindingAttributes => ({
  name,
  identityBindingId: b.id!,
  cluster,
  resourceGroup,
  managedIdentityId: b.properties?.managedIdentity.resourceId ?? "",
  clientId: b.properties?.managedIdentity.clientId,
  objectId: b.properties?.managedIdentity.objectId,
  oidcIssuerUrl: b.properties?.oidcIssuer?.oidcIssuerUrl,
});

export const IdentityBindingProvider = () =>
  Provider.succeed(IdentityBinding, {
    stables: ["name", "identityBindingId", "cluster", "resourceGroup", "managedIdentityId", "clientId", "objectId"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, ["cluster", "managedIdentityId"]);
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
      if (observed !== undefined) return toAttrs(resourceGroup, cluster, name, observed);
      const binding = yield* azure("identityBindings.createOrUpdate", () =>
        client.identityBindings.createOrUpdate(resourceGroup, cluster, name, {
          properties: { managedIdentity: { resourceId: news.managedIdentityId } },
        }),
      ).pipe(retryBusy);
      return toAttrs(resourceGroup, cluster, name, binding);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* containerServiceClient;
      yield* ignoreNotFound(
        azure("identityBindings.delete", () =>
          client.identityBindings.delete(output.resourceGroup, output.cluster, output.name),
        ),
      ).pipe(retryBusy);
    }),
  });
