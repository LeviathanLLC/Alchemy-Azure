import type { Eventhub } from "@azure/arm-eventhub";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, orUndefinedIfNotFound, physicalName, sameName } from "../Arm.ts";
import type { Providers } from "../Providers.ts";
import { eventHubClient } from "./Client.ts";
import { listNone } from "../internal/List.ts";

export interface EventHubProps {
  /** Resource group of the namespace. Changing it replaces the event hub. */
  resourceGroup: string;
  /** Name of the namespace. Changing it replaces the event hub. */
  namespace: string;
  /**
   * Event hub name (1-256 letters, digits, `.`, `_` and `-`). Generated when
   * omitted. Changing it replaces the event hub.
   */
  name?: string;
  /**
   * Number of partitions, 1-32 on Basic/Standard. Basic and Standard can't
   * change it after creation, so changing it replaces the event hub (and
   * drops its events).
   * @default 4
   */
  partitionCount?: number;
  /**
   * Days events are kept: 1 on Basic, up to 7 on Standard, up to 90 on Premium.
   * @default 1
   */
  messageRetentionInDays?: number;
  /**
   * Whether the event hub accepts and serves events.
   * @default "Active"
   */
  status?: "Active" | "Disabled" | "SendDisabled" | "ReceiveDisabled";
  /** Free-form user metadata. */
  userMetadata?: string;
}

export interface EventHubAttributes {
  /** Name of the event hub. */
  name: string;
  /** Name of the event hub (alias of `name`). */
  eventHubName: string;
  /** ARM ID of the event hub: use it as a role-assignment scope. */
  eventHubId: string;
  /** Resource group of the namespace. */
  resourceGroup: string;
  /** Name of the namespace. */
  namespace: string;
  /** Number of partitions. */
  partitionCount: number;
  /** Partition IDs. */
  partitionIds: string[];
}

export interface EventHub extends Resource<
  "Azure.EventHubs.EventHub",
  EventHubProps,
  EventHubAttributes,
  never,
  Providers
> {}

/**
 * An event hub in an Event Hubs namespace: a partitioned, append-only
 * event stream.
 *
 * Event hubs carry no tags, so an existing event hub with the same name is
 * adopted silently. Deleting an event hub deletes its events.
 *
 * ### Creating an Event Hub
 * **Example:** Event hub with 8 partitions and a week of retention
 * ```typescript
 * const clicks = yield* Azure.EventHubs.EventHub("clicks", {
 *   resourceGroup: hubs.resourceGroup,
 *   namespace: hubs.namespaceName,
 *   partitionCount: 8,
 *   messageRetentionInDays: 7,
 * });
 * ```
 *
 * @resource
 */
export const EventHub = Resource<EventHub>("Azure.EventHubs.EventHub");

const eventHubName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 256, lowercase: true });

const getEventHub = (resourceGroup: string, namespace: string, name: string) =>
  Effect.flatMap(eventHubClient, (client) =>
    orUndefinedIfNotFound(
      azure("eventHubs.get", () => client.eventHubs.get(resourceGroup, namespace, name)),
    ),
  );

const desiredEventHub = (news: EventHubProps) => ({
  partitionCount: news.partitionCount ?? 4,
  messageRetentionInDays: news.messageRetentionInDays ?? 1,
  status: news.status ?? "Active",
  ...(news.userMetadata !== undefined ? { userMetadata: news.userMetadata } : {}),
});

const toAttrs = (
  resourceGroup: string,
  namespace: string,
  name: string,
  hub: Eventhub,
): EventHubAttributes => ({
  name,
  eventHubName: name,
  eventHubId: hub.id!,
  resourceGroup,
  namespace,
  partitionCount: hub.partitionCount ?? 0,
  partitionIds: hub.partitionIds ?? [],
});

export const EventHubProvider = () =>
  Provider.succeed(EventHub, {
    stables: ["name", "eventHubName", "eventHubId", "resourceGroup", "namespace"],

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
      // Basic/Standard can't repartition an event hub.
      if (isResolved(n.partitionCount) && (n.partitionCount ?? 4) !== (olds?.partitionCount ?? 4))
        return { action: "replace", deleteFirst: pinned } as const;
      return undefined;
    }),

    // Untagged child resource: deleted with its parent, nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const namespace = output?.namespace ?? olds.namespace;
      const name = output?.name ?? (yield* eventHubName(id, olds.name));
      const observed = yield* getEventHub(resourceGroup, namespace, name);
      return observed === undefined ? undefined : toAttrs(resourceGroup, namespace, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* eventHubClient;
      const { resourceGroup, namespace } = news;
      const name = news.name ?? output?.name ?? (yield* eventHubName(id, undefined));
      const desired = desiredEventHub(news);

      const observed = yield* getEventHub(resourceGroup, namespace, name);
      const inSync =
        observed !== undefined &&
        (Object.keys(desired) as Array<keyof typeof desired>).every(
          (key) => observed[key] === desired[key],
        );
      if (inSync) return toAttrs(resourceGroup, namespace, name, observed);

      // PUT is an upsert.
      const hub = yield* azure("eventHubs.createOrUpdate", () =>
        client.eventHubs.createOrUpdate(resourceGroup, namespace, name, desired),
      );
      return toAttrs(resourceGroup, namespace, name, hub);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* eventHubClient;
      yield* ignoreNotFound(
        azure("eventHubs.delete", () =>
          client.eventHubs.delete(output.resourceGroup, output.namespace, output.name),
        ),
      );
    }),
  });
