import type { SBQueue } from "@azure/arm-servicebus";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, orUndefinedIfNotFound, physicalName, sameName } from "../Arm.ts";
import { serviceBusClient } from "../Clients.ts";
import type { Providers } from "../Providers.ts";
import { listNone } from "../internal/List.ts";

export interface QueueProps {
  /** Resource group of the namespace. Changing it replaces the queue. */
  resourceGroup: string;
  /** Name of the namespace. Changing it replaces the queue. */
  namespace: string;
  /** Queue name (1-260 characters). Generated when omitted. Changing it replaces the queue. */
  name?: string;
  /** Deliveries before a message is dead-lettered. @default 10 */
  maxDeliveryCount?: number;
  /** ISO 8601 peek-lock duration, at most 5 minutes. @default "PT1M" */
  lockDuration?: string;
  /** ISO 8601 message time to live. @default service default (P14D on Basic/Standard) */
  defaultMessageTimeToLive?: string;
  /** Move expired messages to the dead-letter queue. @default false */
  deadLetteringOnMessageExpiration?: boolean;
  /** Require sessions (ordered, grouped processing). Changing it replaces the queue. @default false */
  requiresSession?: boolean;
  /** Detect duplicate message IDs. Changing it replaces the queue. @default false */
  requiresDuplicateDetection?: boolean;
  /** Partition the queue across message brokers. Changing it replaces the queue. @default false */
  enablePartitioning?: boolean;
  /** Maximum size in megabytes. @default 1024 */
  maxSizeInMegabytes?: number;
}

export interface QueueAttributes {
  /** Name of the queue. */
  name: string;
  /** Name of the queue (alias of `name`). */
  queueName: string;
  /** ARM ID of the queue: use it as a role-assignment scope. */
  queueId: string;
  /** Resource group of the namespace. */
  resourceGroup: string;
  /** Name of the namespace. */
  namespace: string;
}

export interface Queue extends Resource<
  "Azure.ServiceBus.Queue",
  QueueProps,
  QueueAttributes,
  never,
  Providers
> {}

/**
 * A Service Bus queue. Queues carry no tags, so an existing queue with the
 * same name is adopted silently. Deleting a queue deletes its messages.
 *
 * ### Creating a Queue
 * **Example:** Queue with sessions and dead-lettering
 * ```typescript
 * const orders = yield* Azure.ServiceBus.Queue("orders", {
 *   resourceGroup: bus.resourceGroup,
 *   namespace: bus.namespaceName,
 *   requiresSession: true,
 *   deadLetteringOnMessageExpiration: true,
 * });
 * ```
 *
 * @resource
 */
export const Queue = Resource<Queue>("Azure.ServiceBus.Queue");

const queueName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 260, lowercase: true });

const getQueue = (resourceGroup: string, namespace: string, name: string) =>
  Effect.flatMap(serviceBusClient, (client) =>
    orUndefinedIfNotFound(azure("queues.get", () => client.queues.get(resourceGroup, namespace, name))),
  );

const IMMUTABLE = ["requiresSession", "requiresDuplicateDetection", "enablePartitioning"] as const;

const desiredQueue = (news: QueueProps): SBQueue => ({
  maxDeliveryCount: news.maxDeliveryCount ?? 10,
  lockDuration: news.lockDuration ?? "PT1M",
  deadLetteringOnMessageExpiration: news.deadLetteringOnMessageExpiration ?? false,
  requiresSession: news.requiresSession ?? false,
  requiresDuplicateDetection: news.requiresDuplicateDetection ?? false,
  enablePartitioning: news.enablePartitioning ?? false,
  maxSizeInMegabytes: news.maxSizeInMegabytes ?? 1024,
  ...(news.defaultMessageTimeToLive ? { defaultMessageTimeToLive: news.defaultMessageTimeToLive } : {}),
});

const toAttrs = (resourceGroup: string, namespace: string, name: string, queue: SBQueue): QueueAttributes => ({
  name,
  queueName: name,
  queueId: queue.id!,
  resourceGroup,
  namespace,
});

export const QueueProvider = () =>
  Provider.succeed(Queue, {
    stables: ["name", "queueName", "queueId", "resourceGroup", "namespace"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      const pinned = typeof n.name === "string";
      for (const [key, current] of [
        ["name", output.name],
        ["resourceGroup", output.resourceGroup],
        ["namespace", output.namespace],
      ] as const) {
        if (n[key] === undefined) continue;
        if (typeof n[key] !== "string" || !sameName(n[key] as string, current))
          return { action: "replace", deleteFirst: pinned } as const;
      }
      for (const key of IMMUTABLE) {
        if (!isResolved(n[key])) continue;
        if ((n[key] ?? false) !== (olds?.[key] ?? false)) return { action: "replace", deleteFirst: pinned } as const;
      }
      return undefined;
    }),

    // Untagged child resource: deleted with its parent, nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const namespace = output?.namespace ?? olds.namespace;
      const name = output?.name ?? (yield* queueName(id, olds.name));
      const observed = yield* getQueue(resourceGroup, namespace, name);
      return observed === undefined ? undefined : toAttrs(resourceGroup, namespace, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* serviceBusClient;
      const { resourceGroup, namespace } = news;
      const name = news.name ?? output?.name ?? (yield* queueName(id, undefined));
      const desired = desiredQueue(news);

      const observed = yield* getQueue(resourceGroup, namespace, name);
      const inSync =
        observed !== undefined &&
        (Object.keys(desired) as Array<keyof SBQueue>).every((key) => observed[key] === desired[key]);
      if (inSync) return toAttrs(resourceGroup, namespace, name, observed);

      // PUT is an upsert.
      const queue = yield* azure("queues.createOrUpdate", () =>
        client.queues.createOrUpdate(resourceGroup, namespace, name, desired),
      );
      return toAttrs(resourceGroup, namespace, name, queue);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* serviceBusClient;
      yield* ignoreNotFound(
        azure("queues.delete", () => client.queues.delete(output.resourceGroup, output.namespace, output.name)),
      );
    }),
  });
