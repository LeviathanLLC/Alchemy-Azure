import type { StorageQueue } from "@azure/arm-storage";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, orUndefinedIfNotFound, physicalName } from "../Arm.ts";
import { storageClient } from "../Clients.ts";
import type { Providers } from "../Providers.ts";
import { listNone } from "../internal/List.ts";
import { placementChanged, sameStringMap } from "./internal/Child.ts";

export interface QueueProps {
  /** Resource group of the storage account. Changing it replaces the queue. */
  resourceGroup: string;
  /** Name of the storage account. Changing it replaces the queue. */
  storageAccount: string;
  /**
   * Queue name: 3-63 lowercase letters, digits and `-`. Generated when
   * omitted. Changing it replaces the queue.
   */
  name?: string;
  /** Queue metadata. */
  metadata?: Record<string, string>;
}

export interface QueueAttributes {
  /** Name of the queue. */
  name: string;
  /** Name of the queue (alias of `name`). */
  queueName: string;
  /** ARM ID of the queue: use it as a role-assignment scope (`StorageQueueDataContributor`). */
  queueId: string;
  /** Resource group of the storage account. */
  resourceGroup: string;
  /** Name of the storage account. */
  storageAccount: string;
}

export interface Queue extends Resource<
  "Azure.Storage.Queue",
  QueueProps,
  QueueAttributes,
  never,
  Providers
> {}

/**
 * A queue in a storage account (Azure Queue Storage).
 *
 * Queues carry no tags, so an existing queue with the same name is adopted
 * silently. Deleting a queue deletes its messages.
 *
 * ### Creating a Queue
 * **Example:** Work queue an app identity can send to and receive from
 * ```typescript
 * const jobs = yield* Azure.Storage.Queue("jobs", {
 *   resourceGroup: account.resourceGroup,
 *   storageAccount: account.storageAccountName,
 * });
 * yield* Azure.Authorization.RoleAssignment("app-uses-jobs", {
 *   scope: jobs.queueId,
 *   roleDefinitionId: Azure.Authorization.BuiltInRole.StorageQueueDataContributor,
 *   principalId: identity.principalId,
 *   principalType: "ServicePrincipal",
 * });
 * ```
 *
 * @resource
 */
export const Queue = Resource<Queue>("Azure.Storage.Queue");

const queueName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 63, lowercase: true });

const getQueue = (resourceGroup: string, account: string, name: string) =>
  Effect.flatMap(storageClient, (client) =>
    orUndefinedIfNotFound(azure("queue.get", () => client.queue.get(resourceGroup, account, name))),
  );

const toAttrs = (resourceGroup: string, account: string, name: string, queue: StorageQueue): QueueAttributes => ({
  name,
  queueName: name,
  queueId: queue.id!,
  resourceGroup,
  storageAccount: account,
});

export const QueueProvider = () =>
  Provider.succeed(Queue, {
    stables: ["name", "queueName", "queueId", "resourceGroup", "storageAccount"],

    diff: Effect.fn(function* ({ news, output }) {
      return output === undefined ? undefined : placementChanged(news, output);
    }),

    // Untagged child resource: deleted with its parent, nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const account = output?.storageAccount ?? olds.storageAccount;
      const name = output?.name ?? (yield* queueName(id, olds.name));
      const observed = yield* getQueue(resourceGroup, account, name);
      return observed === undefined ? undefined : toAttrs(resourceGroup, account, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* storageClient;
      const { resourceGroup, storageAccount } = news;
      const name = news.name ?? output?.name ?? (yield* queueName(id, undefined));
      const metadata = news.metadata ?? {};

      let observed = yield* getQueue(resourceGroup, storageAccount, name);
      if (observed === undefined) {
        observed = yield* azure("queue.create", () =>
          client.queue.create(resourceGroup, storageAccount, name, { metadata }),
        );
      } else if (!sameStringMap(observed.metadata, metadata)) {
        observed = yield* azure("queue.update", () =>
          client.queue.update(resourceGroup, storageAccount, name, { metadata }),
        );
      }
      return toAttrs(resourceGroup, storageAccount, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* storageClient;
      yield* ignoreNotFound(
        azure("queue.delete", () => client.queue.delete(output.resourceGroup, output.storageAccount, output.name)),
      );
    }),
  });
