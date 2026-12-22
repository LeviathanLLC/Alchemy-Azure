import type {
  StorageAccount as SdkStorageAccount,
  StorageAccountUpdateParameters,
} from "@azure/arm-storage";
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
import { storageClient } from "../Clients.ts";
import { armDiff } from "../internal/Diff.ts";
import type { Providers } from "../Providers.ts";
import { listOwned } from "../internal/List.ts";

export type StorageSku =
  | "Standard_LRS"
  | "Standard_GRS"
  | "Standard_RAGRS"
  | "Standard_ZRS"
  | "Standard_GZRS"
  | "Standard_RAGZRS"
  | "Premium_LRS"
  | "Premium_ZRS"
  | (string & {});

export interface StorageAccountProps {
  /** Resource group to create the account in. Changing it replaces the account. */
  resourceGroup: string;
  /**
   * Globally unique account name: 3-24 lowercase letters and digits.
   * Generated when omitted. Changing it replaces the account.
   */
  name?: string;
  /**
   * Location of the account. Changing it replaces the account.
   * @default the resource group's location
   */
  location?: string;
  /**
   * Replication SKU. Can be changed in place between most Standard SKUs.
   * @default "Standard_LRS"
   */
  sku?: StorageSku;
  /**
   * Account kind. Changing it replaces the account.
   * @default "StorageV2"
   */
  kind?: "StorageV2" | "BlockBlobStorage" | "FileStorage" | "BlobStorage" | "Storage";
  /**
   * Default access tier for blobs.
   * @default "Hot"
   */
  accessTier?: "Hot" | "Cool" | "Cold";
  /**
   * Enable a hierarchical namespace (Data Lake Storage Gen2). Changing it
   * replaces the account.
   * @default false
   */
  isHnsEnabled?: boolean;
  /**
   * Allow containers to be configured for anonymous public read access.
   * @default false
   */
  allowBlobPublicAccess?: boolean;
  /**
   * Allow requests authorized with the account access key. Set `false` to
   * require Microsoft Entra ID (RBAC) everywhere.
   * @default true
   */
  allowSharedKeyAccess?: boolean;
  /**
   * Minimum TLS version for requests.
   * @default "TLS1_2"
   */
  minimumTlsVersion?: "TLS1_2" | "TLS1_3";
  /**
   * Allow public network access.
   * @default "Enabled"
   */
  publicNetworkAccess?: "Enabled" | "Disabled";
  /** User tags. */
  tags?: Record<string, string>;
}

export interface StorageAccountAttributes {
  /** Name of the account. */
  name: string;
  /** Name of the account (alias of `name`). */
  storageAccountName: string;
  /** ARM ID of the account: use it as a role-assignment scope. */
  storageAccountId: string;
  /** Resource group of the account. */
  resourceGroup: string;
  /** Location of the account. */
  location: string;
  /** Replication SKU. */
  sku: string;
  /** Account kind. */
  kind: string;
  /** Public endpoints of the account's services. */
  primaryEndpoints: {
    blob: string | undefined;
    queue: string | undefined;
    table: string | undefined;
    file: string | undefined;
    dfs: string | undefined;
    web: string | undefined;
  };
  /** User tags. */
  tags: Record<string, string>;
}

export interface StorageAccount extends Resource<
  "Azure.Storage.StorageAccount",
  StorageAccountProps,
  StorageAccountAttributes,
  never,
  Providers
> {}

/**
 * An Azure Storage account (`Microsoft.Storage/storageAccounts`): Blob,
 * Queue, Table and File storage behind one globally unique name.
 *
 * Secure defaults: TLS 1.2 minimum, HTTPS only, and no anonymous blob
 * access. Prefer role assignments (`Storage Blob Data Contributor`, ...) over
 * account keys.
 *
 * ### Creating a Storage Account
 * **Example:** General-purpose v2 account
 * ```typescript
 * const account = yield* Azure.Storage.StorageAccount("files", {
 *   resourceGroup: group.resourceGroupName,
 *   sku: "Standard_LRS",
 * });
 * ```
 *
 * **Example:** Data Lake Storage Gen2 account, keys disabled
 * ```typescript
 * const lake = yield* Azure.Storage.StorageAccount("lake", {
 *   resourceGroup: group.resourceGroupName,
 *   isHnsEnabled: true,
 *   allowSharedKeyAccess: false,
 * });
 * ```
 *
 * @resource
 */
export const StorageAccount = Resource<StorageAccount>("Azure.Storage.StorageAccount");

const accountName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 24, lowercase: true, alphanumeric: true, suffixLength: 10 });

const getAccount = (resourceGroup: string, name: string) =>
  Effect.flatMap(storageClient, (client) =>
    orUndefinedIfNotFound(
      azure("storageAccounts.getProperties", () =>
        client.storageAccounts.getProperties(resourceGroup, name),
      ),
    ),
  );

const toAttrs = (resourceGroup: string, name: string, account: SdkStorageAccount): StorageAccountAttributes => ({
  name,
  storageAccountName: name,
  storageAccountId: account.id!,
  resourceGroup,
  location: account.location,
  sku: account.sku?.name ?? "",
  kind: account.kind ?? "",
  primaryEndpoints: {
    blob: account.primaryEndpoints?.blob,
    queue: account.primaryEndpoints?.queue,
    table: account.primaryEndpoints?.table,
    file: account.primaryEndpoints?.file,
    dfs: account.primaryEndpoints?.dfs,
    web: account.primaryEndpoints?.web,
  },
  tags: userTags(account.tags),
});

/** Only general-purpose v2 and Blob storage accounts have an access tier. */
const supportsAccessTier = (kind: string | undefined) =>
  kind === undefined || kind === "StorageV2" || kind === "BlobStorage";

/** Desired mutable settings, with defaults applied. */
const desiredSettings = (news: StorageAccountProps) => ({
  sku: news.sku ?? "Standard_LRS",
  accessTier: news.accessTier ?? "Hot",
  allowBlobPublicAccess: news.allowBlobPublicAccess ?? false,
  allowSharedKeyAccess: news.allowSharedKeyAccess ?? true,
  minimumTlsVersion: news.minimumTlsVersion ?? "TLS1_2",
  publicNetworkAccess: news.publicNetworkAccess ?? "Enabled",
  enableHttpsTrafficOnly: true,
});

export const StorageAccountProvider = () =>
  Provider.succeed(StorageAccount, {
    stables: ["name", "storageAccountName", "storageAccountId", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, ["kind", "isHnsEnabled"]);
    }),

    list: () =>
      listOwned(
        "Microsoft.Storage/storageAccounts",
        (r) =>
          getAccount(r.resourceGroup, r.name).pipe(
            Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o)),
          )
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* accountName(id, olds.name));
      const observed = yield* getAccount(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Storage");
      const client = yield* storageClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* accountName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const settings = desiredSettings(news);

      // Observe.
      let observed = yield* getAccount(resourceGroup, name);

      // Ensure. Creation is a long-running operation; awaiting the poller
      // returns the provisioned account.
      if (observed === undefined) {
        const location = yield* resolveLocation(resourceGroup, news.location, output?.location);
        observed = yield* azure("storageAccounts.create", () =>
          client.storageAccounts.create(resourceGroup, name, {
            location,
            kind: news.kind ?? "StorageV2",
            sku: { name: settings.sku },
            ...(supportsAccessTier(news.kind) ? { accessTier: settings.accessTier } : {}),
            isHnsEnabled: news.isHnsEnabled ?? false,
            allowBlobPublicAccess: settings.allowBlobPublicAccess,
            allowSharedKeyAccess: settings.allowSharedKeyAccess,
            minimumTlsVersion: settings.minimumTlsVersion,
            publicNetworkAccess: settings.publicNetworkAccess,
            enableHttpsTrafficOnly: settings.enableHttpsTrafficOnly,
            tags,
          }),
        );
      }

      // Sync each mutable setting against observed state; PATCH only the delta.
      const patch: StorageAccountUpdateParameters = {};
      if (observed.sku?.name !== settings.sku) patch.sku = { name: settings.sku };
      if (
        supportsAccessTier(observed.kind) &&
        observed.accessTier !== undefined &&
        observed.accessTier !== settings.accessTier
      )
        patch.accessTier = settings.accessTier;
      if ((observed.allowBlobPublicAccess ?? false) !== settings.allowBlobPublicAccess)
        patch.allowBlobPublicAccess = settings.allowBlobPublicAccess;
      if ((observed.allowSharedKeyAccess ?? true) !== settings.allowSharedKeyAccess)
        patch.allowSharedKeyAccess = settings.allowSharedKeyAccess;
      if (observed.minimumTlsVersion !== settings.minimumTlsVersion)
        patch.minimumTlsVersion = settings.minimumTlsVersion;
      if ((observed.publicNetworkAccess ?? "Enabled") !== settings.publicNetworkAccess)
        patch.publicNetworkAccess = settings.publicNetworkAccess;
      if (observed.enableHttpsTrafficOnly !== true) patch.enableHttpsTrafficOnly = true;
      if (tagsDiffer(observed.tags, tags)) patch.tags = tags;
      if (Object.keys(patch).length > 0) {
        observed = yield* azure("storageAccounts.update", () =>
          client.storageAccounts.update(resourceGroup, name, patch),
        );
      }
      return toAttrs(resourceGroup, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* storageClient;
      yield* ignoreNotFound(
        azure("storageAccounts.delete", () =>
          client.storageAccounts.delete(output.resourceGroup, output.name),
        ),
      );
    }),
  });
