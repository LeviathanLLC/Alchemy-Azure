import type { ConsumerGroup as SdkConsumerGroup } from "@azure/arm-eventhub";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, orUndefinedIfNotFound, physicalName, sameName } from "../Arm.ts";
import type { Providers } from "../Providers.ts";
import { eventHubClient } from "./Client.ts";
import { listNone } from "../internal/List.ts";

export interface ConsumerGroupProps {
  /** Resource group of the namespace. Changing it replaces the consumer group. */
  resourceGroup: string;
  /** Name of the namespace. Changing it replaces the consumer group. */
  namespace: string;
  /** Name of the event hub. Changing it replaces the consumer group. */
  eventHub: string;
  /**
   * Consumer group name (1-50 letters, digits, `.`, `_` and `-`). Generated
   * when omitted. Changing it replaces the consumer group. `$Default` exists
   * in every event hub and can't be managed here.
   */
  name?: string;
  /** Free-form user metadata. */
  userMetadata?: string;
}

export interface ConsumerGroupAttributes {
  /** Name of the consumer group. */
  name: string;
  /** Name of the consumer group (alias of `name`). */
  consumerGroupName: string;
  /** ARM ID of the consumer group. */
  consumerGroupId: string;
  /** Resource group of the namespace. */
  resourceGroup: string;
  /** Name of the namespace. */
  namespace: string;
  /** Name of the event hub. */
  eventHub: string;
}

export interface ConsumerGroup extends Resource<
  "Azure.EventHubs.ConsumerGroup",
  ConsumerGroupProps,
  ConsumerGroupAttributes,
  never,
  Providers
> {}

/** `$Default` is built into every event hub and can't be created or deleted. */
export class DefaultConsumerGroupNotManageable extends Data.TaggedError(
  "Azure.EventHubs.DefaultConsumerGroupNotManageable",
)<{ readonly message: string }> {}

/**
 * A consumer group of an event hub: an independent view (read position) of
 * its stream for one consuming application. Basic namespaces allow only
 * `$Default`.
 *
 * Consumer groups carry no tags, so an existing group with the same name is
 * adopted silently.
 *
 * ### Creating a Consumer Group
 * **Example:** Consumer group for an analytics job
 * ```typescript
 * const analytics = yield* Azure.EventHubs.ConsumerGroup("analytics", {
 *   resourceGroup: hubs.resourceGroup,
 *   namespace: hubs.namespaceName,
 *   eventHub: clicks.eventHubName,
 * });
 * ```
 *
 * @resource
 */
export const ConsumerGroup = Resource<ConsumerGroup>("Azure.EventHubs.ConsumerGroup");

const groupName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 50, lowercase: true });

const getGroup = (resourceGroup: string, namespace: string, eventHub: string, name: string) =>
  Effect.flatMap(eventHubClient, (client) =>
    orUndefinedIfNotFound(
      azure("consumerGroups.get", () =>
        client.consumerGroups.get(resourceGroup, namespace, eventHub, name),
      ),
    ),
  );

const toAttrs = (
  props: { resourceGroup: string; namespace: string; eventHub: string },
  name: string,
  group: SdkConsumerGroup,
): ConsumerGroupAttributes => ({
  name,
  consumerGroupName: name,
  consumerGroupId: group.id!,
  resourceGroup: props.resourceGroup,
  namespace: props.namespace,
  eventHub: props.eventHub,
});

export const ConsumerGroupProvider = () =>
  Provider.succeed(ConsumerGroup, {
    stables: ["name", "consumerGroupName", "consumerGroupId", "resourceGroup", "namespace", "eventHub"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      const pinned = typeof n.name === "string";
      for (const [key, current] of [
        ["name", output.name],
        ["resourceGroup", output.resourceGroup],
        ["namespace", output.namespace],
        ["eventHub", output.eventHub],
      ] as const) {
        if (n[key] === undefined) continue;
        if (typeof n[key] !== "string" || !sameName(n[key] as string, current))
          return { action: "replace", deleteFirst: pinned } as const;
      }
      return undefined;
    }),

    // Untagged child resource: deleted with its parent, nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const props = output ?? olds;
      const name = output?.name ?? (yield* groupName(id, olds.name));
      const observed = yield* getGroup(props.resourceGroup, props.namespace, props.eventHub, name);
      return observed === undefined ? undefined : toAttrs(props, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* eventHubClient;
      const { resourceGroup, namespace, eventHub } = news;
      const name = news.name ?? output?.name ?? (yield* groupName(id, undefined));
      if (name.toLowerCase() === "$default") {
        return yield* new DefaultConsumerGroupNotManageable({
          message: "`$Default` exists in every event hub; read from it without declaring it.",
        });
      }

      const observed = yield* getGroup(resourceGroup, namespace, eventHub, name);
      if (observed !== undefined && (observed.userMetadata ?? undefined) === news.userMetadata) {
        return toAttrs(news, name, observed);
      }
      // PUT is an upsert.
      const group = yield* azure("consumerGroups.createOrUpdate", () =>
        client.consumerGroups.createOrUpdate(resourceGroup, namespace, eventHub, name, {
          ...(news.userMetadata !== undefined ? { userMetadata: news.userMetadata } : {}),
        }),
      );
      return toAttrs(news, name, group);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* eventHubClient;
      yield* ignoreNotFound(
        azure("consumerGroups.delete", () =>
          client.consumerGroups.delete(output.resourceGroup, output.namespace, output.eventHub, output.name),
        ),
      );
    }),
  });
