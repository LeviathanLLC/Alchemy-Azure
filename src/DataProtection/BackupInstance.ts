import type {
  BackupDatasourceParametersUnion,
  BackupInstance as SdkBackupInstance,
  BackupInstanceResource,
  DataStoreParametersUnion,
  UserFacingError,
} from "@azure/arm-dataprotection";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import {
  azure,
  type AzureError,
  ignoreNotFound,
  nameOf,
  orUndefinedIfNotFound,
  physicalName,
  retryWhile,
  sameName,
} from "../Arm.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { dataProtectionClient } from "./Client.ts";

/** What to back up of an AKS cluster. */
export interface KubernetesBackupProps {
  /** Namespaces to back up. @default all */
  includedNamespaces?: string[];
  /** Namespaces to skip. */
  excludedNamespaces?: string[];
  /** Kubernetes resource types to back up, e.g. `deployments`. @default all */
  includedResourceTypes?: string[];
  /** Kubernetes resource types to skip. */
  excludedResourceTypes?: string[];
  /** Only resources matching these label selectors, e.g. `app=web`. */
  labelSelectors?: string[];
  /** Back up cluster-scoped resources (CRDs, cluster roles, ...). @default true */
  includeClusterScopeResources?: boolean;
  /** Snapshot persistent volumes. @default true */
  snapshotVolumes?: boolean;
}

export interface BackupInstanceProps {
  /** Resource group of the vault. Changing it replaces the instance. */
  resourceGroup: string;
  /** Name of the `Azure.DataProtection.BackupVault`. Changing it replaces the instance. */
  vault: string;
  /** Name of the instance. Generated when omitted. Changing it replaces the instance. */
  name?: string;
  /** ARM ID of the `Azure.DataProtection.BackupPolicy` to apply. */
  policyId: string;
  /** ARM ID of what to back up: an AKS cluster, a storage account, a managed disk. Changing it replaces the instance. */
  datasourceId: string;
  /**
   * Datasource type, the policy's `datasourceType`, e.g.
   * `Microsoft.ContainerService/managedClusters`,
   * `Microsoft.Storage/storageAccounts/blobServices` or
   * `Microsoft.Compute/disks`. Changing it replaces the instance.
   */
  datasourceType: string;
  /** Location of the datasource. Changing it replaces the instance. @default the vault's location */
  datasourceLocation?: string;
  /**
   * ARM ID of the resource group that receives snapshots (AKS volumes,
   * managed disks): the operational store.
   */
  snapshotResourceGroupId?: string;
  /** AKS only: what to back up. */
  kubernetes?: KubernetesBackupProps;
  /** Vaulted blob backup only: the containers to back up. */
  blobContainers?: string[];
  /** Display name in the portal. @default Azure's default */
  friendlyName?: string;
  /**
   * Anything from the role assignments (and extension) the vault needs,
   * e.g. their IDs. The instance then depends on them: it's created after
   * them and, on destroy, deleted before them. Without it, deleting a role
   * assignment on a protected storage account fails with `ScopeLocked`,
   * because Azure Backup locks the account while it is protected. Never
   * sent to Azure; changing it changes nothing.
   */
  dependsOn?: unknown[];
}

export interface BackupInstanceAttributes {
  /** Name of the instance. */
  name: string;
  /** ARM ID of the instance. */
  backupInstanceId: string;
  /** Resource group of the vault. */
  resourceGroup: string;
  /** Name of the vault. */
  vault: string;
  /** ARM ID of the datasource. */
  datasourceId: string;
  /** Protection state, e.g. `ProtectionConfigured`. */
  protectionState: string | undefined;
}

export interface BackupInstance extends Resource<
  "Azure.DataProtection.BackupInstance",
  BackupInstanceProps,
  BackupInstanceAttributes,
  never,
  Providers
> {}

/**
 * Protection of one resource by an `Azure.DataProtection.BackupVault`
 * (`backupVaults/backupInstances`): an AKS cluster, a storage account's
 * blobs or a managed disk, backed up on a `BackupPolicy`.
 *
 * Azure validates the instance before creating it (`validateForBackup`) and
 * reports missing permissions there; while new role assignments propagate,
 * creation retries for up to ten minutes. List the role assignments in
 * `dependsOn`. Operational blob backup puts a delete lock on the storage
 * account, which Azure removes with the instance. Deleting the instance stops
 * protection and deletes its backups (with the vault's soft delete on, they
 * stay soft-deleted, and the vault can't be deleted until they expire).
 *
 * ### Blobs
 * **Example:** Operational backup of a storage account's blobs
 * ```typescript
 * const grant = yield* Azure.Authorization.RoleAssignment("vault-blob-backup", {
 *   scope: account.storageAccountId,
 *   roleDefinitionId: Azure.DataProtection.BackupRole.StorageAccountBackupContributor,
 *   principalId: vault.principalId,
 *   principalType: "ServicePrincipal",
 * });
 * yield* Azure.DataProtection.BackupInstance("blobs", {
 *   resourceGroup: vault.resourceGroup,
 *   vault: vault.vaultName,
 *   policyId: blobPolicy.policyId,
 *   datasourceId: account.storageAccountId,
 *   datasourceType: "Microsoft.Storage/storageAccounts/blobServices",
 *   dependsOn: [grant.roleAssignmentId],
 * });
 * ```
 *
 * ### AKS
 * Backup for AKS needs, besides the vault and an AKS policy:
 * - the Backup extension (`microsoft.dataprotection.kubernetes`) in the
 *   cluster, as an `Azure.KubernetesConfiguration.Extension`, configured with
 *   a storage account and blob container for backup data;
 * - a Trusted Access binding from the vault to the cluster, as an
 *   `Azure.ContainerService.TrustedAccessRoleBinding` with role
 *   `Microsoft.DataProtection/backupVaults/backup-operator`;
 * - role assignments: the vault's identity needs `Reader` on the cluster and
 *   `Reader` on the snapshot resource group; the cluster's identity needs
 *   `Contributor` on the snapshot resource group; the extension's identity
 *   needs `Storage Blob Data Contributor` on the storage account.
 *
 * **Example:** Back up an AKS cluster every 4 hours
 * ```typescript
 * const snapshots = yield* Azure.Resources.ResourceGroup("aks-snapshots");
 * const backupData = yield* Azure.Storage.StorageAccount("aksbackup", { resourceGroup });
 * const container = yield* Azure.Storage.BlobContainer("aksbackup-container", {
 *   resourceGroup,
 *   storageAccount: backupData.storageAccountName,
 * });
 * const extension = yield* Azure.KubernetesConfiguration.Extension("backup", {
 *   clusterId: cluster.clusterId,
 *   extensionType: "microsoft.dataprotection.kubernetes",
 *   releaseTrain: "stable",
 *   configurationSettings: {
 *     "configuration.backupStorageLocation.bucket": container.containerName,
 *     "configuration.backupStorageLocation.config.resourceGroup": resourceGroup,
 *     "configuration.backupStorageLocation.config.storageAccount": backupData.storageAccountName,
 *     "configuration.backupStorageLocation.config.subscriptionId": subscriptionId,
 *     // Entra auth with the extension identity, as `az k8s-extension create` sets up:
 *     // without it the extension needs the storage account key.
 *     "configuration.backupStorageLocation.config.useAAD": "true",
 *     "configuration.backupStorageLocation.config.storageAccountURI": Output.interpolate`https://${backupData.storageAccountName}.blob.core.windows.net/`,
 *     "credentials.tenantId": tenantId,
 *   },
 * });
 * const grants = [
 *   ["ext-blob", backupData.storageAccountId, BuiltInRole.StorageBlobDataContributor, extension.principalId],
 *   ["vault-cluster", cluster.clusterId, BuiltInRole.Reader, vault.principalId],
 *   ["vault-snapshots", snapshots.resourceGroupId, BuiltInRole.Reader, vault.principalId],
 *   ["cluster-snapshots", snapshots.resourceGroupId, BuiltInRole.Contributor, cluster.principalId],
 * ] as const;
 * const prerequisites: unknown[] = [extension.extensionId];
 * for (const [id, scope, role, principalId] of grants) {
 *   const grant = yield* Azure.Authorization.RoleAssignment(id, {
 *     scope, roleDefinitionId: role, principalId, principalType: "ServicePrincipal",
 *   });
 *   prerequisites.push(grant.roleAssignmentId);
 * }
 * const access = yield* Azure.ContainerService.TrustedAccessRoleBinding("vault-access", {
 *   resourceGroup,
 *   cluster: cluster.clusterName,
 *   sourceResourceId: vault.vaultId,
 *   roles: ["Microsoft.DataProtection/backupVaults/backup-operator"],
 * });
 * yield* Azure.DataProtection.BackupInstance("aks-backup", {
 *   resourceGroup: vault.resourceGroup,
 *   vault: vault.vaultName,
 *   policyId: aksPolicy.policyId,
 *   datasourceId: cluster.clusterId,
 *   datasourceType: "Microsoft.ContainerService/managedClusters",
 *   snapshotResourceGroupId: snapshots.resourceGroupId,
 *   kubernetes: { excludedNamespaces: ["kube-system"] },
 *   dependsOn: [...prerequisites, access.bindingId],
 * });
 * ```
 *
 * @resource
 */
export const BackupInstance = Resource<BackupInstance>("Azure.DataProtection.BackupInstance");

export class BackupProtectionFailed extends Data.TaggedError("Azure.DataProtection.BackupProtectionFailed")<{
  readonly message: string;
}> {}

const instanceName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 60 });

const getInstance = (resourceGroup: string, vault: string, name: string) =>
  Effect.flatMap(dataProtectionClient, (client) =>
    orUndefinedIfNotFound(
      azure("backupInstances.get", () => client.backupInstances.get(resourceGroup, vault, name)),
    ),
  );

/** `Microsoft.Storage/storageAccounts` from `/subscriptions/.../providers/Microsoft.Storage/storageAccounts/x`. */
const armResourceType = (armId: string) => {
  const segments = armId.split("/").filter(Boolean);
  const at = segments.findIndex((s) => s.toLowerCase() === "providers");
  const rest = segments.slice(at + 1);
  return [rest[0], ...rest.slice(1).filter((_, i) => i % 2 === 0)].join("/");
};

const isAks = (datasourceType: string) => datasourceType.toLowerCase() === "microsoft.containerservice/managedclusters";

/** The policy parameters the props describe, or undefined when there are none. */
export const policyParameters = (p: BackupInstanceProps) => {
  const dataStoreParametersList: DataStoreParametersUnion[] | undefined =
    p.snapshotResourceGroupId !== undefined
      ? [
          {
            objectType: "AzureOperationalStoreParameters",
            dataStoreType: "OperationalStore",
            resourceGroupId: p.snapshotResourceGroupId,
          },
        ]
      : undefined;
  const k = p.kubernetes ?? (isAks(p.datasourceType) ? {} : undefined);
  const backupDatasourceParametersList: BackupDatasourceParametersUnion[] | undefined =
    k !== undefined
      ? [
          {
            objectType: "KubernetesClusterBackupDatasourceParameters",
            snapshotVolumes: k.snapshotVolumes ?? true,
            includeClusterScopeResources: k.includeClusterScopeResources ?? true,
            ...(k.includedNamespaces !== undefined ? { includedNamespaces: k.includedNamespaces } : {}),
            ...(k.excludedNamespaces !== undefined ? { excludedNamespaces: k.excludedNamespaces } : {}),
            ...(k.includedResourceTypes !== undefined ? { includedResourceTypes: k.includedResourceTypes } : {}),
            ...(k.excludedResourceTypes !== undefined ? { excludedResourceTypes: k.excludedResourceTypes } : {}),
            ...(k.labelSelectors !== undefined ? { labelSelectors: k.labelSelectors } : {}),
          },
        ]
      : p.blobContainers !== undefined
        ? [{ objectType: "BlobBackupDatasourceParameters", containersList: p.blobContainers }]
        : undefined;
  return dataStoreParametersList === undefined && backupDatasourceParametersList === undefined
    ? undefined
    : {
        ...(dataStoreParametersList ? { dataStoreParametersList } : {}),
        ...(backupDatasourceParametersList ? { backupDatasourceParametersList } : {}),
      };
};

const sorted = (xs: readonly string[] | undefined | null) => [...(xs ?? [])].map((x) => x.toLowerCase()).sort();

/** The mutable part of an instance, normalized; Azure's defaults and casing don't count as changes. */
export const instanceView = (i: Pick<SdkBackupInstance, "policyInfo" | "friendlyName">, news: BackupInstanceProps) => {
  const params = i.policyInfo?.policyParameters;
  const ds = params?.dataStoreParametersList?.[0] as { resourceGroupId?: string } | undefined;
  const bp = params?.backupDatasourceParametersList?.[0] as Record<string, any> | undefined;
  const k = bp?.objectType === "KubernetesClusterBackupDatasourceParameters" ? bp : undefined;
  return JSON.stringify({
    policy: i.policyInfo?.policyId?.toLowerCase(),
    snapshotGroup: news.snapshotResourceGroupId === undefined ? null : (ds?.resourceGroupId?.toLowerCase() ?? null),
    kubernetes:
      k === undefined
        ? null
        : {
            snapshotVolumes: k.snapshotVolumes ?? true,
            clusterScope: k.includeClusterScopeResources ?? true,
            included: sorted(k.includedNamespaces),
            excluded: sorted(k.excludedNamespaces),
            includedTypes: sorted(k.includedResourceTypes),
            excludedTypes: sorted(k.excludedResourceTypes),
            labels: sorted(k.labelSelectors),
          },
    containers: bp?.containersList === undefined ? null : sorted(bp.containersList),
    friendlyName: news.friendlyName === undefined ? null : (i.friendlyName ?? null),
  });
};

const toAttrs = (resourceGroup: string, vault: string, name: string, i: BackupInstanceResource): BackupInstanceAttributes => ({
  name,
  backupInstanceId: i.id!,
  resourceGroup,
  vault,
  datasourceId: i.properties?.dataSourceInfo.resourceID ?? "",
  protectionState: i.properties?.currentProtectionState,
});

const describe = (e: UserFacingError | undefined): string =>
  e === undefined
    ? "unknown error"
    : [e.code, e.message, ...(e.recommendedAction ?? []), ...(e.details ?? []).map(describe)].filter(Boolean).join(": ");

/** Missing roles show up as validation errors until new role assignments propagate. */
const isPermissionError = (e: AzureError) =>
  /permission|authoriz|RoleAssignment|not have access|forbidden/i.test(`${e.code ?? ""} ${e.message}`);

const retryPermissions = retryWhile(isPermissionError, { times: 30, spacing: "20 seconds" });

/** Another operation on the instance or vault still running. */
const retryBusy = retryWhile(
  (e) => e.statusCode === 409 || /another operation|in progress|UserErrorConflictingOperation/i.test(`${e.code ?? ""} ${e.message}`),
  { times: 30, spacing: "20 seconds" },
);

const FAILED_STATES = new Set(["ConfiguringProtectionFailed", "ProtectionError"]);
const SETTLING_STATES = new Set(["ConfiguringProtection", "UpdatingProtection"]);

/** Wait until Azure has finished configuring protection; fail with its error if it couldn't. */
const settle = (resourceGroup: string, vault: string, name: string) =>
  Effect.gen(function* () {
    const current = yield* getInstance(resourceGroup, vault, name);
    const state = current?.properties?.currentProtectionState;
    if (state !== undefined && FAILED_STATES.has(state)) {
      return yield* Effect.fail(
        new BackupProtectionFailed({
          message: `Backup instance ${name}: ${state}: ${describe(
            current?.properties?.protectionErrorDetails ?? current?.properties?.protectionStatus?.errorDetails,
          )}`,
        }),
      );
    }
    return current;
  }).pipe(
    Effect.repeat({
      while: (i) => i !== undefined && SETTLING_STATES.has(i.properties?.currentProtectionState ?? ""),
      schedule: Schedule.spaced("15 seconds"),
      times: 60,
    }),
  );

export const BackupInstanceProvider = () =>
  Provider.succeed(BackupInstance, {
    stables: ["name", "backupInstanceId", "resourceGroup", "vault", "datasourceId"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      const pinned = typeof n.name === "string";
      const replace = { action: "replace", deleteFirst: pinned } as const;
      for (const [key, current] of [
        ["name", output.name],
        ["resourceGroup", output.resourceGroup],
        ["vault", output.vault],
        ["datasourceId", output.datasourceId],
      ] as const) {
        if (n[key] === undefined) continue;
        if (!isResolved(n[key]) || !sameName(n[key] as string, current)) return replace;
      }
      for (const key of ["datasourceType", "datasourceLocation"] as const) {
        if (isResolved(n[key]) && JSON.stringify(n[key]) !== JSON.stringify(olds?.[key])) return replace;
      }
      return undefined;
    }),

    // Untagged child of the vault: deleted with it.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const vault = output?.vault ?? olds.vault;
      const name = output?.name ?? (yield* instanceName(id, olds.name));
      const observed = yield* getInstance(resourceGroup, vault, name);
      return observed === undefined ? undefined : toAttrs(resourceGroup, vault, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* dataProtectionClient;
      const { resourceGroup, vault } = news;
      const name = news.name ?? output?.name ?? (yield* instanceName(id, undefined));
      const policyParams = policyParameters(news);
      const desiredPolicy = { policyId: news.policyId, ...(policyParams ? { policyParameters: policyParams } : {}) };

      const observed = yield* getInstance(resourceGroup, vault, name);
      if (observed?.properties !== undefined) {
        if (
          instanceView(observed.properties, news) ===
          instanceView({ policyInfo: desiredPolicy, friendlyName: news.friendlyName }, news)
        ) {
          return toAttrs(resourceGroup, vault, name, (yield* settle(resourceGroup, vault, name)) ?? observed);
        }
        const current = observed.properties;
        yield* azure("backupInstances.createOrUpdate", () =>
          client.backupInstances.createOrUpdate(resourceGroup, vault, name, {
            properties: {
              ...current,
              policyInfo: desiredPolicy,
              ...(news.friendlyName !== undefined ? { friendlyName: news.friendlyName } : {}),
            },
          }),
        ).pipe(retryBusy, retryPermissions);
        const updated = yield* settle(resourceGroup, vault, name);
        return toAttrs(resourceGroup, vault, name, updated ?? observed);
      }

      const location =
        news.datasourceLocation ??
        (yield* azure("backupVaults.get", () => client.backupVaults.get(resourceGroup, vault))).location;
      const source = {
        resourceID: news.datasourceId,
        resourceUri: news.datasourceId,
        resourceName: nameOf(news.datasourceId),
        resourceType: armResourceType(news.datasourceId),
        resourceLocation: location,
        datasourceType: news.datasourceType,
      };
      const instance: SdkBackupInstance = {
        objectType: "BackupInstance",
        dataSourceInfo: { ...source, objectType: "Datasource" },
        ...(isAks(news.datasourceType) ? { dataSourceSetInfo: { ...source, objectType: "DatasourceSet" } } : {}),
        policyInfo: desiredPolicy,
        ...(news.friendlyName !== undefined ? { friendlyName: news.friendlyName } : {}),
      };
      // Validation reports missing permissions and extension problems with
      // Azure's own explanation, before anything is created.
      yield* azure("backupInstances.validateForBackup", () =>
        client.backupInstances.validateForBackup(resourceGroup, vault, { backupInstance: instance }),
      ).pipe(retryBusy, retryPermissions);
      yield* azure("backupInstances.createOrUpdate", () =>
        client.backupInstances.createOrUpdate(resourceGroup, vault, name, { properties: instance }),
      ).pipe(retryBusy, retryPermissions);
      const created = yield* settle(resourceGroup, vault, name);
      if (created === undefined) {
        return yield* Effect.fail(new BackupProtectionFailed({ message: `Backup instance ${name} was not created.` }));
      }
      return toAttrs(resourceGroup, vault, name, created);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* dataProtectionClient;
      yield* ignoreNotFound(
        azure("backupInstances.delete", () =>
          client.backupInstances.delete(output.resourceGroup, output.vault, output.name),
        ),
      ).pipe(retryBusy);
    }),
  });
