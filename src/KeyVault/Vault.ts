import type { Vault as SdkVault, VaultPatchProperties } from "@azure/arm-keyvault";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import {
  azure,
  desiredTags,
  hasCode,
  ensureRegistered,
  ignoreNotFound,
  isOwned,
  orUndefinedIfNotFound,
  physicalName,
  resolveLocation,
  tagsDiffer,
  userTags,
} from "../Arm.ts";
import type { AccessPolicyEntry } from "@azure/arm-keyvault";
import { authorizationClient, keyVaultClient } from "../Clients.ts";
import { azureEnvironment, deployerObjectId, deployerTenantId } from "../Environment.ts";
import { BuiltInRole } from "../Authorization/BuiltInRole.ts";
import { stableGuid } from "./DataPlane.ts";
import { armDiff } from "../internal/Diff.ts";
import type { Providers } from "../Providers.ts";
import { listOwned } from "../internal/List.ts";

export interface VaultProps {
  /** Resource group to create the vault in. Changing it replaces the vault. */
  resourceGroup: string;
  /**
   * Globally unique vault name: 3-24 letters, digits and `-`, starting with a
   * letter. Generated when omitted. Changing it replaces the vault.
   */
  name?: string;
  /**
   * Location of the vault. Changing it replaces the vault.
   * @default the resource group's location
   */
  location?: string;
  /**
   * Entra tenant that authenticates requests to the vault.
   * @default the deploying identity's tenant
   */
  tenantId?: string;
  /**
   * Pricing tier. `premium` adds HSM-protected keys.
   * @default "standard"
   */
  sku?: "standard" | "premium";
  /**
   * Authorize data-plane access with Azure RBAC (`Key Vault Secrets User`,
   * ...) instead of access policies.
   * @default true
   */
  enableRbacAuthorization?: boolean;
  /**
   * Days a deleted vault (and deleted secrets, keys, certificates) stays
   * recoverable, 7-90. Azure only lets you set it at creation; changing it
   * replaces the vault.
   * @default 90
   */
  softDeleteRetentionInDays?: number;
  /**
   * Forbid purging deleted vaults and objects until the retention period
   * ends. Cannot be turned off once on.
   * @default false
   */
  enablePurgeProtection?: boolean;
  /**
   * Allow public network access.
   * @default "Enabled"
   */
  publicNetworkAccess?: "Enabled" | "Disabled";
  /**
   * Purge the vault after deleting it, freeing its globally unique name at
   * once instead of after the soft-delete retention period. Has no effect
   * with purge protection on.
   * @default false
   */
  purgeOnDelete?: boolean;
  /**
   * Give the deploying identity full data-plane access (secrets, keys,
   * certificates), which `Azure.KeyVault.Secret`, `Key` and `Certificate`
   * need: the `Key Vault Administrator` role on the vault with RBAC, an
   * access policy without. Removed again when turned off or the vault is
   * deleted. New role assignments take a minute or two to apply; the
   * secret, key and certificate resources wait for them.
   * @default false
   */
  grantDeployerAccess?: boolean;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface VaultAttributes {
  /** Name of the vault. */
  name: string;
  /** Name of the vault (alias of `name`). */
  vaultName: string;
  /** ARM ID of the vault: use it as a role-assignment scope. */
  vaultId: string;
  /** Data-plane URI, e.g. `https://my-vault.vault.azure.net/`. */
  vaultUri: string;
  /** Resource group of the vault. */
  resourceGroup: string;
  /** Location of the vault. */
  location: string;
  /** Tenant that authenticates requests to the vault. */
  tenantId: string;
  /** Object ID of the deploying identity granted data-plane access, if any. */
  deployerPrincipalId?: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface Vault extends Resource<
  "Azure.KeyVault.Vault",
  VaultProps,
  VaultAttributes,
  never,
  Providers
> {}

/**
 * An Azure Key Vault (`Microsoft.KeyVault/vaults`) for secrets, keys and
 * certificates. RBAC authorization is on by default: grant access with
 * `Azure.Authorization.RoleAssignment` and the `KeyVaultSecretsUser` /
 * `KeyVaultSecretsOfficer` built-in roles.
 *
 * Deleted vaults are soft-deleted and keep their name reserved for
 * `softDeleteRetentionInDays`. Generated names are unique per instance, so a
 * redeploy never collides; set `purgeOnDelete` to free a pinned name at once.
 *
 * ### Creating a Vault
 * **Example:** Vault whose secrets an app identity can read
 * ```typescript
 * const vault = yield* Azure.KeyVault.Vault("secrets", {
 *   resourceGroup: group.resourceGroupName,
 * });
 * yield* Azure.Authorization.RoleAssignment("app-reads-secrets", {
 *   scope: vault.vaultId,
 *   roleDefinitionId: Azure.Authorization.BuiltInRole.KeyVaultSecretsUser,
 *   principalId: identity.principalId,
 *   principalType: "ServicePrincipal",
 * });
 * ```
 *
 * @resource
 */
export const Vault = Resource<Vault>("Azure.KeyVault.Vault");

const vaultName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 24, suffixLength: 8 });

const getVault = (resourceGroup: string, name: string) =>
  Effect.flatMap(keyVaultClient, (client) =>
    orUndefinedIfNotFound(azure("vaults.get", () => client.vaults.get(resourceGroup, name))),
  );

/** The deployer's role assignment on an RBAC vault: a stable name, so it is found again. */
const deployerAssignment = (vaultId: string, principalId: string) =>
  Effect.gen(function* () {
    const env = yield* azureEnvironment;
    return {
      name: stableGuid(vaultId, principalId, BuiltInRole.KeyVaultAdministrator),
      roleDefinitionId: `/subscriptions/${env.subscriptionId}/providers/Microsoft.Authorization/roleDefinitions/${BuiltInRole.KeyVaultAdministrator}`,
    };
  });

const ALL_PERMISSIONS = {
  secrets: ["all"],
  keys: ["all"],
  certificates: ["all"],
} as const;

const grantDeployer = (resourceGroup: string, name: string, vault: SdkVault, principalId: string) =>
  Effect.gen(function* () {
    if (vault.properties.enableRbacAuthorization) {
      const client = yield* authorizationClient;
      const { name: assignment, roleDefinitionId } = yield* deployerAssignment(vault.id!, principalId);
      const existing = yield* orUndefinedIfNotFound(
        azure("roleAssignments.get", () => client.roleAssignments.get(vault.id!, assignment)),
      );
      if (existing !== undefined) return;
      yield* azure("roleAssignments.create", () =>
        client.roleAssignments.create(vault.id!, assignment, { roleDefinitionId, principalId }),
      ).pipe(Effect.catchIf(hasCode("RoleAssignmentExists"), () => Effect.void));
      return;
    }
    const policies = vault.properties.accessPolicies ?? [];
    const has = policies.some(
      (p) =>
        p.objectId === principalId &&
        (["secrets", "keys", "certificates"] as const).every((k) =>
          (p.permissions[k] ?? []).some((x) => String(x).toLowerCase() === "all"),
        ),
    );
    if (has) return;
    const client = yield* keyVaultClient;
    const entry: AccessPolicyEntry = {
      tenantId: vault.properties.tenantId,
      objectId: principalId,
      permissions: { secrets: [...ALL_PERMISSIONS.secrets], keys: [...ALL_PERMISSIONS.keys], certificates: [...ALL_PERMISSIONS.certificates] },
    };
    yield* azure("vaults.updateAccessPolicy", () =>
      client.vaults.updateAccessPolicy(resourceGroup, name, "add", { properties: { accessPolicies: [entry] } }),
    );
  });

const revokeDeployer = (resourceGroup: string, name: string, vault: SdkVault | undefined, vaultId: string, principalId: string) =>
  Effect.gen(function* () {
    const auth = yield* authorizationClient;
    const { name: assignment } = yield* deployerAssignment(vaultId, principalId);
    yield* ignoreNotFound(azure("roleAssignments.delete", () => auth.roleAssignments.delete(vaultId, assignment)));
    if (vault !== undefined && (vault.properties.accessPolicies ?? []).some((p) => p.objectId === principalId)) {
      const client = yield* keyVaultClient;
      yield* ignoreNotFound(
        azure("vaults.updateAccessPolicy", () =>
          client.vaults.updateAccessPolicy(resourceGroup, name, "remove", {
            properties: {
              accessPolicies: [{ tenantId: vault.properties.tenantId, objectId: principalId, permissions: {} }],
            },
          }),
        ),
      );
    }
  });

const toAttrs = (resourceGroup: string, name: string, vault: SdkVault): VaultAttributes => ({
  name,
  vaultName: name,
  vaultId: vault.id!,
  vaultUri: vault.properties.vaultUri ?? `https://${name}.vault.azure.net/`,
  resourceGroup,
  location: vault.location ?? "",
  tenantId: vault.properties.tenantId,
  tags: userTags(vault.tags),
});

export const VaultProvider = () =>
  Provider.succeed(Vault, {
    stables: ["name", "vaultName", "vaultId", "vaultUri", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, ["softDeleteRetentionInDays"]);
    }),

    list: () =>
      listOwned(
        "Microsoft.KeyVault/vaults",
        (r) =>
          getVault(r.resourceGroup, r.name).pipe(
            Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o)),
          )
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* vaultName(id, olds.name));
      const observed = yield* getVault(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = {
        ...toAttrs(resourceGroup, name, observed),
        ...(output?.deployerPrincipalId ? { deployerPrincipalId: output.deployerPrincipalId } : {}),
      };
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.KeyVault");
      const client = yield* keyVaultClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* vaultName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const tenantId = news.tenantId ?? output?.tenantId ?? (yield* deployerTenantId);
      const desired = {
        tenantId,
        sku: { family: "A", name: news.sku ?? "standard" } as const,
        enableRbacAuthorization: news.enableRbacAuthorization ?? true,
        publicNetworkAccess: news.publicNetworkAccess ?? "Enabled",
        // `enablePurgeProtection: false` is rejected by ARM; omit it instead.
        ...(news.enablePurgeProtection ? { enablePurgeProtection: true } : {}),
      };

      let observed = yield* getVault(resourceGroup, name);
      if (observed === undefined) {
        const location = yield* resolveLocation(resourceGroup, news.location, output?.location);
        observed = yield* azure("vaults.createOrUpdate", () =>
          client.vaults.createOrUpdate(resourceGroup, name, {
            location,
            tags,
            properties: {
              ...desired,
              softDeleteRetentionInDays: news.softDeleteRetentionInDays ?? 90,
              enableSoftDelete: true,
              accessPolicies: [],
            },
          }),
        );
      } else {
        const current = observed.properties;
        const patch: VaultPatchProperties = {};
        if (current.tenantId !== desired.tenantId) patch.tenantId = desired.tenantId;
        if (current.sku.name !== desired.sku.name) patch.sku = desired.sku;
        if ((current.enableRbacAuthorization ?? false) !== desired.enableRbacAuthorization)
          patch.enableRbacAuthorization = desired.enableRbacAuthorization;
        if ((current.publicNetworkAccess ?? "Enabled") !== desired.publicNetworkAccess)
          patch.publicNetworkAccess = desired.publicNetworkAccess;
        if (news.enablePurgeProtection && current.enablePurgeProtection !== true)
          patch.enablePurgeProtection = true;
        const tagsChanged = tagsDiffer(observed.tags, tags);
        if (Object.keys(patch).length > 0 || tagsChanged) {
          observed = yield* azure("vaults.update", () =>
            client.vaults.update(resourceGroup, name, {
              ...(tagsChanged ? { tags } : {}),
              ...(Object.keys(patch).length > 0 ? { properties: patch } : {}),
            }),
          );
        }
      }
      let deployerPrincipalId: string | undefined;
      if (news.grantDeployerAccess) {
        deployerPrincipalId = yield* deployerObjectId;
        yield* grantDeployer(resourceGroup, name, observed, deployerPrincipalId);
      }
      // Turned off, or a different deployer now: remove the earlier grant.
      if (output?.deployerPrincipalId && output.deployerPrincipalId !== deployerPrincipalId) {
        yield* revokeDeployer(resourceGroup, name, observed, observed.id!, output.deployerPrincipalId);
      }
      return { ...toAttrs(resourceGroup, name, observed), ...(deployerPrincipalId ? { deployerPrincipalId } : {}) };
    }),

    delete: Effect.fn(function* ({ olds, output }) {
      const client = yield* keyVaultClient;
      const existing = yield* getVault(output.resourceGroup, output.name);
      // A role assignment outlives the vault it is scoped to: remove it first.
      if (output.deployerPrincipalId) {
        yield* revokeDeployer(output.resourceGroup, output.name, undefined, output.vaultId, output.deployerPrincipalId);
      }
      yield* ignoreNotFound(
        azure("vaults.delete", () => client.vaults.delete(output.resourceGroup, output.name)),
      );
      const purgeProtected = existing?.properties.enablePurgeProtection === true;
      if (olds?.purgeOnDelete && !purgeProtected) {
        yield* ignoreNotFound(
          azure("vaults.purgeDeleted", () => client.vaults.purgeDeleted(output.name, output.location)),
        );
      }
    }),
  });
