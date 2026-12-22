import type { SBTopic } from "@azure/arm-servicebus";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, orUndefinedIfNotFound, physicalName, sameName } from "../Arm.ts";
import { serviceBusClient } from "../Clients.ts";
import type { Providers } from "../Providers.ts";
import { listNone } from "../internal/List.ts";

export interface TopicProps {
  /** Resource group of the namespace. Changing it replaces the topic. */
  resourceGroup: string;
  /** Name of the namespace (Standard or Premium tier). Changing it replaces the topic. */
  namespace: string;
  /** Topic name (1-260 characters). Generated when omitted. Changing it replaces the topic. */
  name?: string;
  /** ISO 8601 message time to live. @default service default (P14D on Standard) */
  defaultMessageTimeToLive?: string;
  /** Maximum size in megabytes. @default 1024 */
  maxSizeInMegabytes?: number;
  /** Detect duplicate message IDs. Changing it replaces the topic. @default false */
  requiresDuplicateDetection?: boolean;
  /** ISO 8601 window for duplicate detection. @default service default ("PT10M") */
  duplicateDetectionHistoryTimeWindow?: string;
  /** Partition the topic across message brokers. Changing it replaces the topic. @default false */
  enablePartitioning?: boolean;
  /** Deliver messages in the order they were sent. @default false */
  supportOrdering?: boolean;
  /** Batch server-side store operations. @default true */
  enableBatchedOperations?: boolean;
}

export interface TopicAttributes {
  /** Name of the topic. */
  name: string;
  /** Name of the topic (alias of `name`). */
  topicName: string;
  /** ARM ID of the topic: use it as a role-assignment scope. */
  topicId: string;
  /** Resource group of the namespace. */
  resourceGroup: string;
  /** Name of the namespace. */
  namespace: string;
}

export interface Topic extends Resource<
  "Azure.ServiceBus.Topic",
  TopicProps,
  TopicAttributes,
  never,
  Providers
> {}

/**
 * A Service Bus topic: publishers send to the topic and every
 * {@link Subscription} gets its own copy of each matching message. Topics
 * need a `Standard` or `Premium` namespace.
 *
 * Topics carry no tags, so an existing topic with the same name is adopted
 * silently. Deleting a topic deletes its subscriptions and messages.
 *
 * ### Creating a Topic
 * **Example:** Topic an app identity can publish to
 * ```typescript
 * const events = yield* Azure.ServiceBus.Topic("events", {
 *   resourceGroup: bus.resourceGroup,
 *   namespace: bus.namespaceName,
 * });
 * yield* Azure.Authorization.RoleAssignment("app-publishes", {
 *   scope: events.topicId,
 *   roleDefinitionId: Azure.Authorization.BuiltInRole.AzureServiceBusDataSender,
 *   principalId: identity.principalId,
 *   principalType: "ServicePrincipal",
 * });
 * ```
 *
 * @resource
 */
export const Topic = Resource<Topic>("Azure.ServiceBus.Topic");

const topicName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 260, lowercase: true });

const getTopic = (resourceGroup: string, namespace: string, name: string) =>
  Effect.flatMap(serviceBusClient, (client) =>
    orUndefinedIfNotFound(azure("topics.get", () => client.topics.get(resourceGroup, namespace, name))),
  );

const IMMUTABLE = ["requiresDuplicateDetection", "enablePartitioning"] as const;

const desiredTopic = (news: TopicProps): SBTopic => ({
  maxSizeInMegabytes: news.maxSizeInMegabytes ?? 1024,
  requiresDuplicateDetection: news.requiresDuplicateDetection ?? false,
  enablePartitioning: news.enablePartitioning ?? false,
  supportOrdering: news.supportOrdering ?? false,
  enableBatchedOperations: news.enableBatchedOperations ?? true,
  ...(news.defaultMessageTimeToLive ? { defaultMessageTimeToLive: news.defaultMessageTimeToLive } : {}),
  ...(news.duplicateDetectionHistoryTimeWindow
    ? { duplicateDetectionHistoryTimeWindow: news.duplicateDetectionHistoryTimeWindow }
    : {}),
});

const toAttrs = (resourceGroup: string, namespace: string, name: string, topic: SBTopic): TopicAttributes => ({
  name,
  topicName: name,
  topicId: topic.id!,
  resourceGroup,
  namespace,
});

export const TopicProvider = () =>
  Provider.succeed(Topic, {
    stables: ["name", "topicName", "topicId", "resourceGroup", "namespace"],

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
      const name = output?.name ?? (yield* topicName(id, olds.name));
      const observed = yield* getTopic(resourceGroup, namespace, name);
      return observed === undefined ? undefined : toAttrs(resourceGroup, namespace, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* serviceBusClient;
      const { resourceGroup, namespace } = news;
      const name = news.name ?? output?.name ?? (yield* topicName(id, undefined));
      const desired = desiredTopic(news);

      const observed = yield* getTopic(resourceGroup, namespace, name);
      const inSync =
        observed !== undefined &&
        (Object.keys(desired) as Array<keyof SBTopic>).every((key) => observed[key] === desired[key]);
      if (inSync) return toAttrs(resourceGroup, namespace, name, observed);

      // PUT is an upsert.
      const topic = yield* azure("topics.createOrUpdate", () =>
        client.topics.createOrUpdate(resourceGroup, namespace, name, desired),
      );
      return toAttrs(resourceGroup, namespace, name, topic);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* serviceBusClient;
      yield* ignoreNotFound(
        azure("topics.delete", () => client.topics.delete(output.resourceGroup, output.namespace, output.name)),
      );
    }),
  });
