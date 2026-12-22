import * as Layer from "effect/Layer";
import { BlobContainer, BlobContainerProvider } from "./BlobContainer.ts";
import { FileShare, FileShareProvider } from "./FileShare.ts";
import { ManagementPolicy, ManagementPolicyProvider } from "./ManagementPolicy.ts";
import { Queue, QueueProvider } from "./Queue.ts";
import { StorageAccount, StorageAccountProvider } from "./StorageAccount.ts";
import { Table, TableProvider } from "./Table.ts";

/** Resource classes of this service. */
export const resources = [StorageAccount, BlobContainer, Queue, Table, FileShare, ManagementPolicy] as const;

/** Provider layers of this service. */
export const layers = () =>
  Layer.mergeAll(
    StorageAccountProvider(),
    BlobContainerProvider(),
    QueueProvider(),
    TableProvider(),
    FileShareProvider(),
    ManagementPolicyProvider(),
  );
