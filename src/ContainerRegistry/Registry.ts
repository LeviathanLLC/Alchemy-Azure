import type { Registry as SdkRegistry, RegistryUpdateParameters } from "@azure/arm-containerregistry";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import {
  azure,
  desiredTags,
  ensureRegistered,
  ignoreNotFound,
  isOwned,
  orUndefinedIfNotFound,
  physicalName,
  resolveLocation,
  tagsDiffer,
  userTags,
} from "../Arm.ts";
import { armDiff } from "../internal/Diff.ts";
import type { Providers } from "../Providers.ts";
import { containerRegistryClient } from "./Client.ts";
import { listOwned } from "../internal/List.ts";

export interface RegistryProps {
  /** Resource group to create the registry in. Changing it replaces the registry. */
  resourceGroup: string;
  /**
   * Globally unique name: 5-50 letters and digits. Generated when omitted.
   * Changing it replaces the registry.
   */
  name?: string;
  /**
   * Location of the registry. Changing it replaces the registry.
   * @default the resource group's location
   */
  location?: string;
  /**
   * Service tier. `Premium` adds private endpoints, geo-replication and
   * zone redundancy.
   * @default "Basic"
   */
  sku?: "Basic" | "Standard" | "Premium";
  /**
   * Enable the admin username/password. Prefer `AcrPull`/`AcrPush` role
   * assignments to managed identities.
   * @default false
   */
  adminUserEnabled?: boolean;
  /** @default "Enabled" */
  publicNetworkAccess?: "Enabled" | "Disabled";
  /** Allow pulls without authentication (Standard and Premium). @default false */
  anonymousPullEnabled?: boolean;
  /** Zone redundancy (Premium). Changing it replaces the registry. */
  zoneRedundant?: boolean;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface RegistryAttributes {
  /** Name of the registry. */
  name: string;
  /** Name of the registry (alias of `name`). */
  registryName: string;
  /** ARM ID of the registry: the scope for `AcrPull` role assignments. */
  registryId: string;
  /** Login server, e.g. `myregistry.azurecr.io`. */
  loginServer: string;
  /** Resource group of the registry. */
  resourceGroup: string;
  /** Location of the registry. */
  location: string;
  /** Service tier. */
  sku: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface Registry extends Resource<
  "Azure.ContainerRegistry.Registry",
  RegistryProps,
  RegistryAttributes,
  never,
  Providers
> {}

/**
 * An Azure Container Registry (`Microsoft.ContainerRegistry/registries`).
 *
 * ### Creating a Registry
 * **Example:** Registry that an AKS cluster pulls from
 * ```typescript
 * const registry = yield* Azure.ContainerRegistry.Registry("images", {
 *   resourceGroup: group.resourceGroupName,
 * });
 * yield* Azure.Authorization.RoleAssignment("aks-pull", {
 *   scope: registry.registryId,
 *   roleDefinitionId: Azure.Authorization.BuiltInRole.AcrPull,
 *   principalId: cluster.kubeletIdentity.objectId,
 *   principalType: "ServicePrincipal",
 * });
 * ```
 *
 * @resource
 */
export const Registry = Resource<Registry>("Azure.ContainerRegistry.Registry");

const registryName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 50, alphanumeric: true, lowercase: true, suffixLength: 10 });

const getRegistry = (resourceGroup: string, name: string) =>
  Effect.flatMap(containerRegistryClient, (client) =>
    orUndefinedIfNotFound(azure("registries.get", () => client.registries.get(resourceGroup, name))),
  );

const toAttrs = (resourceGroup: string, name: string, registry: SdkRegistry): RegistryAttributes => ({
  name,
  registryName: name,
  registryId: registry.id!,
  loginServer: registry.loginServer ?? `${name}.azurecr.io`,
  resourceGroup,
  location: registry.location ?? "",
  sku: registry.sku?.name ?? "Basic",
  tags: userTags(registry.tags),
});

export const RegistryProvider = () =>
  Provider.succeed(Registry, {
    stables: ["name", "registryName", "registryId", "loginServer", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, ["zoneRedundant"]);
    }),

    list: () =>
      listOwned(
        "Microsoft.ContainerRegistry/registries",
        (r) =>
          getRegistry(r.resourceGroup, r.name).pipe(
            Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o)),
          )
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* registryName(id, olds.name));
      const observed = yield* getRegistry(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.ContainerRegistry");
      const client = yield* containerRegistryClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* registryName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const sku = news.sku ?? "Basic";
      const adminUserEnabled = news.adminUserEnabled ?? false;
      const publicNetworkAccess = news.publicNetworkAccess ?? "Enabled";
      const anonymousPullEnabled = news.anonymousPullEnabled ?? false;

      let observed = yield* getRegistry(resourceGroup, name);
      if (observed === undefined) {
        const location = yield* resolveLocation(resourceGroup, news.location, output?.location);
        observed = yield* azure("registries.create", () =>
          client.registries.create(resourceGroup, name, {
            location,
            tags,
            sku: { name: sku },
            adminUserEnabled,
            publicNetworkAccess,
            // Only send non-defaults: Basic rejects anonymous pull outright.
            ...(anonymousPullEnabled ? { anonymousPullEnabled } : {}),
            ...(news.zoneRedundant !== undefined
              ? { zoneRedundancy: news.zoneRedundant ? ("Enabled" as const) : ("Disabled" as const) }
              : {}),
          }),
        );
      } else {
        const patch: RegistryUpdateParameters = {};
        if (observed.sku?.name !== sku) patch.sku = { name: sku };
        if ((observed.adminUserEnabled ?? false) !== adminUserEnabled) patch.adminUserEnabled = adminUserEnabled;
        if ((observed.publicNetworkAccess ?? "Enabled") !== publicNetworkAccess)
          patch.publicNetworkAccess = publicNetworkAccess;
        if ((observed.anonymousPullEnabled ?? false) !== anonymousPullEnabled)
          patch.anonymousPullEnabled = anonymousPullEnabled;
        if (tagsDiffer(observed.tags, tags)) patch.tags = tags;
        if (Object.keys(patch).length > 0) {
          observed = yield* azure("registries.update", () => client.registries.update(resourceGroup, name, patch));
        }
      }
      return toAttrs(resourceGroup, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* containerRegistryClient;
      yield* ignoreNotFound(
        azure("registries.delete", () => client.registries.delete(output.resourceGroup, output.name)),
      );
    }),
  });
