import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, orUndefinedIfNotFound, physicalName, sameName } from "../Arm.ts";
import { storageClient } from "../Clients.ts";
import { azureEnvironment } from "../Environment.ts";
import type { Providers } from "../Providers.ts";
import { listNone } from "../internal/List.ts";

export interface BlobContainerProps {
  /** Resource group of the storage account. Changing it replaces the container. */
  resourceGroup: string;
  /** Name of the storage account. Changing it replaces the container. */
  storageAccount: string;
  /**
   * Container name: 3-63 lowercase letters, digits and `-`. Generated when
   * omitted. Changing it replaces the container.
   */
  name?: string;
  /**
   * Anonymous access level. Anything but `"None"` also needs
   * `allowBlobPublicAccess: true` on the account.
   * @default "None"
   */
  publicAccess?: "None" | "Blob" | "Container";
  /** Container metadata. */
  metadata?: Record<string, string>;
}

export interface BlobContainerAttributes {
  /** Name of the container. */
  name: string;
  /** Name of the container (alias of `name`). */
  containerName: string;
  /** ARM ID of the container: use it as a role-assignment scope. */
  containerId: string;
  /** Resource group of the storage account. */
  resourceGroup: string;
  /** Name of the storage account. */
  storageAccount: string;
  /** Anonymous access level. */
  publicAccess: string;
}

export interface BlobContainer extends Resource<
  "Azure.Storage.BlobContainer",
  BlobContainerProps,
  BlobContainerAttributes,
  never,
  Providers
> {}

/**
 * A blob container in a storage account.
 *
 * Containers carry no tags, so an existing container with the same name is
 * adopted silently. Deleting a container deletes every blob in it.
 *
 * ### Creating a Container
 * **Example:** Private container
 * ```typescript
 * const uploads = yield* Azure.Storage.BlobContainer("uploads", {
 *   resourceGroup: account.resourceGroup,
 *   storageAccount: account.storageAccountName,
 * });
 * ```
 *
 * @resource
 */
export const BlobContainer = Resource<BlobContainer>("Azure.Storage.BlobContainer");

const containerName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 63, lowercase: true });

const getContainer = (resourceGroup: string, account: string, name: string) =>
  Effect.flatMap(storageClient, (client) =>
    orUndefinedIfNotFound(
      azure("blobContainers.get", () => client.blobContainers.get(resourceGroup, account, name)),
    ),
  );

const metadataEqual = (a: Record<string, string> | undefined, b: Record<string, string> | undefined) =>
  JSON.stringify(Object.entries(a ?? {}).sort()) === JSON.stringify(Object.entries(b ?? {}).sort());

export const BlobContainerProvider = () =>
  Provider.succeed(BlobContainer, {
    stables: ["name", "containerName", "containerId", "resourceGroup", "storageAccount"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined) return undefined;
      const n = news as Partial<Record<keyof BlobContainerProps, unknown>>;
      const changed = (key: "name" | "resourceGroup" | "storageAccount", current: string) =>
        n[key] !== undefined && (typeof n[key] !== "string" || !sameName(n[key] as string, current));
      if (
        changed("name", output.name) ||
        changed("resourceGroup", output.resourceGroup) ||
        changed("storageAccount", output.storageAccount)
      ) {
        return { action: "replace", deleteFirst: typeof n.name === "string" } as const;
      }
      return undefined;
    }),

    // Untagged child resource: deleted with its parent, nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const account = output?.storageAccount ?? olds.storageAccount;
      const name = output?.name ?? (yield* containerName(id, olds.name));
      const observed = yield* getContainer(resourceGroup, account, name);
      if (observed === undefined) return undefined;
      return {
        name,
        containerName: name,
        containerId: observed.id!,
        resourceGroup,
        storageAccount: account,
        publicAccess: observed.publicAccess ?? "None",
      };
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* storageClient;
      const { resourceGroup, storageAccount } = news;
      const name = news.name ?? output?.name ?? (yield* containerName(id, undefined));
      const publicAccess = news.publicAccess ?? "None";

      let observed = yield* getContainer(resourceGroup, storageAccount, name);
      if (observed === undefined) {
        observed = yield* azure("blobContainers.create", () =>
          client.blobContainers.create(resourceGroup, storageAccount, name, {
            publicAccess,
            metadata: news.metadata,
          }),
        );
      } else if (
        (observed.publicAccess ?? "None") !== publicAccess ||
        !metadataEqual(observed.metadata, news.metadata)
      ) {
        observed = yield* azure("blobContainers.update", () =>
          client.blobContainers.update(resourceGroup, storageAccount, name, {
            publicAccess,
            metadata: news.metadata ?? {},
          }),
        );
      }
      return {
        name,
        containerName: name,
        containerId:
          observed.id ??
          `/subscriptions/${(yield* azureEnvironment).subscriptionId}/resourceGroups/${resourceGroup}` +
            `/providers/Microsoft.Storage/storageAccounts/${storageAccount}/blobServices/default/containers/${name}`,
        resourceGroup,
        storageAccount,
        publicAccess: observed.publicAccess ?? publicAccess,
      };
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* storageClient;
      yield* ignoreNotFound(
        azure("blobContainers.delete", () =>
          client.blobContainers.delete(output.resourceGroup, output.storageAccount, output.name),
        ),
      );
    }),
  });
