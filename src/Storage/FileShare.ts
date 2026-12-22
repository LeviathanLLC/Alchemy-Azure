import type { FileShare as SdkFileShare } from "@azure/arm-storage";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, orUndefinedIfNotFound, physicalName } from "../Arm.ts";
import { storageClient } from "../Clients.ts";
import type { Providers } from "../Providers.ts";
import { listNone } from "../internal/List.ts";
import { placementChanged, sameStringMap } from "./internal/Child.ts";

export interface FileShareProps {
  /** Resource group of the storage account. Changing it replaces the share. */
  resourceGroup: string;
  /** Name of the storage account. Changing it replaces the share. */
  storageAccount: string;
  /**
   * Share name: 3-63 lowercase letters, digits and `-`. Generated when
   * omitted. Changing it replaces the share.
   */
  name?: string;
  /**
   * Maximum size in GiB (1-5120, or up to 102400 with large file shares;
   * at least 100 on premium accounts).
   * @default the service default (5120, or 102400 with large file shares)
   */
  quotaGiB?: number;
  /**
   * Access tier. `Premium` is the only tier, and the default, on
   * FileStorage (premium) accounts.
   * @default the service default ("TransactionOptimized" on standard accounts)
   */
  accessTier?: "TransactionOptimized" | "Hot" | "Cool" | "Premium";
  /**
   * File protocol. `NFS` needs a premium FileStorage account. Changing it
   * replaces the share.
   * @default "SMB"
   */
  enabledProtocols?: "SMB" | "NFS";
  /** Squashing of root users on NFS shares. @default "NoRootSquash" for NFS */
  rootSquash?: "NoRootSquash" | "RootSquash" | "AllSquash";
  /** Share metadata. */
  metadata?: Record<string, string>;
}

export interface FileShareAttributes {
  /** Name of the share. */
  name: string;
  /** Name of the share (alias of `name`). */
  shareName: string;
  /** ARM ID of the share: use it as a role-assignment scope. */
  shareId: string;
  /** Resource group of the storage account. */
  resourceGroup: string;
  /** Name of the storage account. */
  storageAccount: string;
  /** Maximum size in GiB. */
  quotaGiB: number;
  /** Access tier. */
  accessTier: string;
}

export interface FileShare extends Resource<
  "Azure.Storage.FileShare",
  FileShareProps,
  FileShareAttributes,
  never,
  Providers
> {}

/**
 * An Azure Files share in a storage account, mountable over SMB (or NFS on
 * premium accounts) and by Container Apps, App Service and AKS.
 *
 * Shares carry no tags, so an existing share with the same name is adopted
 * silently. Deleting a share deletes its files and snapshots; with share soft
 * delete on (the default for new accounts) it stays recoverable for the
 * account's retention period.
 *
 * ### Creating a File Share
 * **Example:** 100 GiB share on the Cool tier
 * ```typescript
 * const media = yield* Azure.Storage.FileShare("media", {
 *   resourceGroup: account.resourceGroup,
 *   storageAccount: account.storageAccountName,
 *   quotaGiB: 100,
 *   accessTier: "Cool",
 * });
 * ```
 *
 * @resource
 */
export const FileShare = Resource<FileShare>("Azure.Storage.FileShare");

const shareName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 63, lowercase: true });

const getShare = (resourceGroup: string, account: string, name: string) =>
  Effect.flatMap(storageClient, (client) =>
    orUndefinedIfNotFound(azure("fileShares.get", () => client.fileShares.get(resourceGroup, account, name))),
  );

const toAttrs = (resourceGroup: string, account: string, name: string, share: SdkFileShare): FileShareAttributes => ({
  name,
  shareName: name,
  shareId: share.id!,
  resourceGroup,
  storageAccount: account,
  quotaGiB: share.shareQuota ?? 0,
  accessTier: share.accessTier ?? "",
});

/** Settings to send: unset optional ones keep whatever Azure has. */
const desiredShare = (news: FileShareProps): SdkFileShare => ({
  metadata: news.metadata ?? {},
  ...(news.quotaGiB !== undefined ? { shareQuota: news.quotaGiB } : {}),
  ...(news.accessTier !== undefined ? { accessTier: news.accessTier } : {}),
  ...(news.rootSquash !== undefined ? { rootSquash: news.rootSquash } : {}),
});

const inSync = (observed: SdkFileShare, desired: SdkFileShare) =>
  sameStringMap(observed.metadata, desired.metadata) &&
  (desired.shareQuota === undefined || observed.shareQuota === desired.shareQuota) &&
  (desired.accessTier === undefined || observed.accessTier === desired.accessTier) &&
  (desired.rootSquash === undefined || observed.rootSquash === desired.rootSquash);

export const FileShareProvider = () =>
  Provider.succeed(FileShare, {
    stables: ["name", "shareName", "shareId", "resourceGroup", "storageAccount"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      if (output === undefined) return undefined;
      const placement = placementChanged(news, output);
      if (placement) return placement;
      const n = news as Record<string, unknown>;
      if (isResolved(n.enabledProtocols) && (n.enabledProtocols ?? "SMB") !== (olds?.enabledProtocols ?? "SMB"))
        return { action: "replace", deleteFirst: typeof n.name === "string" } as const;
      return undefined;
    }),

    // Untagged child resource: deleted with its parent, nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const account = output?.storageAccount ?? olds.storageAccount;
      const name = output?.name ?? (yield* shareName(id, olds.name));
      const observed = yield* getShare(resourceGroup, account, name);
      return observed === undefined ? undefined : toAttrs(resourceGroup, account, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* storageClient;
      const { resourceGroup, storageAccount } = news;
      const name = news.name ?? output?.name ?? (yield* shareName(id, undefined));
      const desired = desiredShare(news);

      let observed = yield* getShare(resourceGroup, storageAccount, name);
      if (observed === undefined) {
        observed = yield* azure("fileShares.create", () =>
          client.fileShares.create(resourceGroup, storageAccount, name, {
            ...desired,
            enabledProtocols: news.enabledProtocols ?? "SMB",
          }),
        );
      } else if (!inSync(observed, desired)) {
        yield* azure("fileShares.update", () =>
          client.fileShares.update(resourceGroup, storageAccount, name, desired),
        );
        // The PATCH response carries only the properties sent.
        observed = (yield* getShare(resourceGroup, storageAccount, name)) ?? observed;
      }
      return toAttrs(resourceGroup, storageAccount, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* storageClient;
      yield* ignoreNotFound(
        azure("fileShares.delete", () =>
          client.fileShares.delete(output.resourceGroup, output.storageAccount, output.name, { include: "snapshots" }),
        ),
      );
    }),
  });
