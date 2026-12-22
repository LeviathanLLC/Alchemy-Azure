import type {
  AdvancedFilterUnion,
  EventSubscription as SdkEventSubscription,
  EventSubscriptionDestinationUnion,
} from "@azure/arm-eventgrid";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ensureRegistered, ignoreNotFound, orUndefinedIfNotFound, physicalName, retryWhile, sameName } from "../Arm.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { eventGridClient } from "./Client.ts";

/** Where events are delivered. Resource IDs are ARM IDs of the target. */
export type EventSubscriptionDestination =
  | {
      endpointType: "WebHook";
      /** HTTPS URL that answers Event Grid's validation handshake. */
      endpointUrl: string;
      /** @default 1 */
      maxEventsPerBatch?: number;
      /** @default 64 */
      preferredBatchSizeInKilobytes?: number;
    }
  | {
      endpointType: "AzureFunction";
      /** ARM ID of the function: `<function app ID>/functions/<name>`. */
      resourceId: string;
      /** @default 1 */
      maxEventsPerBatch?: number;
      /** @default 64 */
      preferredBatchSizeInKilobytes?: number;
    }
  | {
      endpointType: "StorageQueue";
      /** ARM ID of the storage account. */
      resourceId: string;
      /** Name of the queue in the account. */
      queueName: string;
      /** Seconds a message stays in the queue; -1 for ever. @default 604800 (7 days) */
      queueMessageTimeToLiveInSeconds?: number;
    }
  | { endpointType: "ServiceBusQueue"; /** ARM ID of the queue. */ resourceId: string }
  | { endpointType: "ServiceBusTopic"; /** ARM ID of the topic. */ resourceId: string }
  | { endpointType: "EventHub"; /** ARM ID of the event hub. */ resourceId: string };

export interface EventSubscriptionProps {
  /**
   * ARM ID of the topic to subscribe to: an `Azure.EventGrid.Topic`'s
   * `topicId` or a `SystemTopic`'s `systemTopicId`. Changing it replaces
   * the subscription.
   */
  topicId: string;
  /** Subscription name: 3-64 letters, digits and `-`. Generated when omitted. Changing it replaces the subscription. */
  name?: string;
  /** Where to deliver events. */
  destination: EventSubscriptionDestination;
  /**
   * Deliver with the topic's managed identity instead of keys: the identity
   * needs a data role on the destination (e.g. `Azure Service Bus Data Sender`).
   */
  deliveryIdentity?: "SystemAssigned" | { userAssignedIdentityId: string };
  /** Event types to deliver, e.g. `["Microsoft.Storage.BlobCreated"]`. @default every type */
  includedEventTypes?: string[];
  /** Deliver only events whose subject starts with this, e.g. `"/blobServices/default/containers/uploads/"`. */
  subjectBeginsWith?: string;
  /** Deliver only events whose subject ends with this, e.g. `".jpg"`. */
  subjectEndsWith?: string;
  /** Match `subjectBeginsWith`/`subjectEndsWith` case-sensitively. @default false */
  isSubjectCaseSensitive?: boolean;
  /** Filters on event data fields, in Azure's shape: `{ operatorType: "StringIn", key: "data.api", values: ["PutBlob"] }`. */
  advancedFilters?: AdvancedFilterUnion[];
  /** Schema of delivered events. @default the topic's input schema */
  eventDeliverySchema?: "EventGridSchema" | "CloudEventSchemaV1_0" | "CustomInputSchema";
  /** Delivery attempts before an event is dropped or dead-lettered (1-30). @default 30 */
  maxDeliveryAttempts?: number;
  /** Minutes an undelivered event is retried (1-1440). @default 1440 */
  eventTimeToLiveInMinutes?: number;
  /** Blob container that receives events that couldn't be delivered. */
  deadLetter?: {
    /** ARM ID of the storage account. */
    storageAccountId: string;
    /** Name of the container. */
    containerName: string;
  };
  /** Labels for your own bookkeeping. */
  labels?: string[];
}

export interface EventSubscriptionAttributes {
  /** Name of the subscription. */
  name: string;
  /** ARM ID of the subscription. */
  eventSubscriptionId: string;
  /** ARM ID of the topic. */
  topicId: string;
}

export interface EventSubscription extends Resource<
  "Azure.EventGrid.EventSubscription",
  EventSubscriptionProps,
  EventSubscriptionAttributes,
  never,
  Providers
> {}

/**
 * An Event Grid event subscription on a custom or system topic: which events
 * to deliver, where, and how to retry. Subscriptions carry no tags, so an
 * existing subscription with the same name is adopted silently.
 *
 * A webhook destination must answer Event Grid's validation handshake while
 * the subscription is created; Azure Functions, queues and event hubs need
 * nothing extra. With `deliveryIdentity`, Azure checks the identity's role
 * on the destination at write time: the write is retried for up to six
 * minutes while a role granted in the same deploy propagates.
 *
 * ### Routing Events
 * **Example:** Blob uploads under one container, to a storage queue
 * ```typescript
 * yield* Azure.EventGrid.EventSubscription("uploads", {
 *   topicId: events.systemTopicId,
 *   includedEventTypes: ["Microsoft.Storage.BlobCreated"],
 *   subjectBeginsWith: "/blobServices/default/containers/uploads/",
 *   destination: { endpointType: "StorageQueue", resourceId: storage.storageAccountId, queueName: "uploads" },
 *   maxDeliveryAttempts: 10,
 * });
 * ```
 *
 * @resource
 */
export const EventSubscription = Resource<EventSubscription>("Azure.EventGrid.EventSubscription");

/**
 * Event Grid checks a delivery identity's access to the destination when the
 * subscription is written: a role granted in the same deploy takes minutes to propagate.
 */
const retryUntilAuthorized = retryWhile(
  (e) => /Managed Identity Authorization Error|does not have (authorization|permission)/i.test(e.message),
  { times: 18, spacing: "20 seconds" },
);

const subscriptionName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 64 });

/** `{ systemTopic: [resourceGroup, name] }` for system topics, which have their own API; else the generic scope API. */
const scopeOf = (topicId: string) => {
  const m = topicId.match(/\/resourceGroups\/([^/]+)\/providers\/Microsoft\.EventGrid\/systemTopics\/([^/]+)$/i);
  return m ? { systemTopic: [m[1]!, m[2]!] as const } : { scope: topicId };
};

const getSubscription = (topicId: string, name: string) =>
  Effect.flatMap(eventGridClient, (client) => {
    const at = scopeOf(topicId);
    return orUndefinedIfNotFound(
      at.systemTopic
        ? azure("systemTopicEventSubscriptions.get", () =>
            client.systemTopicEventSubscriptions.get(at.systemTopic[0], at.systemTopic[1], name),
          )
        : azure("eventSubscriptions.get", () => client.eventSubscriptions.get(at.scope!, name)),
    );
  });

const lower = (s: string | undefined) => (s ?? "").toLowerCase();

const sdkDestination = (d: EventSubscriptionDestination): EventSubscriptionDestinationUnion => {
  switch (d.endpointType) {
    case "WebHook":
      return {
        endpointType: "WebHook",
        endpointUrl: d.endpointUrl,
        maxEventsPerBatch: d.maxEventsPerBatch ?? 1,
        preferredBatchSizeInKilobytes: d.preferredBatchSizeInKilobytes ?? 64,
      };
    case "AzureFunction":
      return {
        endpointType: "AzureFunction",
        resourceId: d.resourceId,
        maxEventsPerBatch: d.maxEventsPerBatch ?? 1,
        preferredBatchSizeInKilobytes: d.preferredBatchSizeInKilobytes ?? 64,
      };
    case "StorageQueue":
      return {
        endpointType: "StorageQueue",
        resourceId: d.resourceId,
        queueName: d.queueName,
        queueMessageTimeToLiveInSeconds: d.queueMessageTimeToLiveInSeconds ?? 604800,
      };
    default:
      return { endpointType: d.endpointType, resourceId: d.resourceId };
  }
};

/** Comparable form of a destination; the webhook URL only up to its query string, which Azure never returns. */
const destinationView = (d: Record<string, any> | undefined) => {
  if (d === undefined) return null;
  const type = String(d.endpointType);
  const batch = { max: d.maxEventsPerBatch ?? 1, kb: d.preferredBatchSizeInKilobytes ?? 64 };
  switch (type) {
    case "WebHook":
      return { type, url: lower(d.endpointBaseUrl ?? String(d.endpointUrl ?? "").split("?")[0]), ...batch };
    case "AzureFunction":
      return { type, id: lower(d.resourceId), ...batch };
    case "StorageQueue":
      return { type, id: lower(d.resourceId), queue: d.queueName, ttl: d.queueMessageTimeToLiveInSeconds ?? 604800 };
    default:
      return { type, id: lower(d.resourceId) };
  }
};

const identityView = (i: { type?: string; userAssignedIdentity?: string } | undefined) =>
  i === undefined ? null : { type: i.type, uai: lower(i.userAssignedIdentity) };

const sorted = (xs: string[] | undefined) => [...(xs ?? [])].sort();

/** Canonical JSON of an advanced filter list (keys sorted, order kept). */
const filtersView = (fs: AdvancedFilterUnion[] | undefined) =>
  JSON.stringify(
    (fs ?? []).map((f) => Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined).sort())),
  );

const desiredSubscription = (news: EventSubscriptionProps): SdkEventSubscription => {
  const destination = sdkDestination(news.destination);
  const identity =
    news.deliveryIdentity === undefined
      ? undefined
      : news.deliveryIdentity === "SystemAssigned"
        ? ({ type: "SystemAssigned" } as const)
        : ({ type: "UserAssigned", userAssignedIdentity: news.deliveryIdentity.userAssignedIdentityId } as const);
  return {
    ...(identity ? { deliveryWithResourceIdentity: { identity, destination } } : { destination }),
    filter: {
      includedEventTypes: news.includedEventTypes,
      subjectBeginsWith: news.subjectBeginsWith ?? "",
      subjectEndsWith: news.subjectEndsWith ?? "",
      isSubjectCaseSensitive: news.isSubjectCaseSensitive ?? false,
      ...(news.advancedFilters?.length ? { advancedFilters: news.advancedFilters } : {}),
    },
    ...(news.eventDeliverySchema ? { eventDeliverySchema: news.eventDeliverySchema } : {}),
    retryPolicy: {
      maxDeliveryAttempts: news.maxDeliveryAttempts ?? 30,
      eventTimeToLiveInMinutes: news.eventTimeToLiveInMinutes ?? 1440,
    },
    ...(news.deadLetter
      ? {
          deadLetterDestination: {
            endpointType: "StorageBlob",
            resourceId: news.deadLetter.storageAccountId,
            blobContainerName: news.deadLetter.containerName,
          },
        }
      : {}),
    labels: news.labels ?? [],
  };
};

/**
 * Comparable form of a subscription. Event types are compared only when set:
 * Azure fills in its own list when none is given.
 */
const view = (s: SdkEventSubscription, news: EventSubscriptionProps) => {
  const withIdentity = s.deliveryWithResourceIdentity;
  const deadLetter = s.deadLetterDestination as { resourceId?: string; blobContainerName?: string } | undefined;
  return JSON.stringify({
    destination: destinationView((withIdentity?.destination ?? s.destination) as Record<string, any> | undefined),
    identity: identityView(withIdentity?.identity),
    types: news.includedEventTypes === undefined ? null : sorted(s.filter?.includedEventTypes),
    begins: s.filter?.subjectBeginsWith ?? "",
    ends: s.filter?.subjectEndsWith ?? "",
    caseSensitive: s.filter?.isSubjectCaseSensitive ?? false,
    advanced: filtersView(s.filter?.advancedFilters),
    schema: news.eventDeliverySchema === undefined ? null : (s.eventDeliverySchema ?? null),
    retry: [s.retryPolicy?.maxDeliveryAttempts ?? 30, s.retryPolicy?.eventTimeToLiveInMinutes ?? 1440],
    deadLetter: deadLetter?.resourceId ? [lower(deadLetter.resourceId), deadLetter.blobContainerName] : null,
    labels: sorted(s.labels),
  });
};

const toAttrs = (topicId: string, name: string, s: SdkEventSubscription): EventSubscriptionAttributes => ({
  name,
  eventSubscriptionId: s.id!,
  topicId,
});

export const EventSubscriptionProvider = () =>
  Provider.succeed(EventSubscription, {
    stables: ["name", "eventSubscriptionId", "topicId"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      const pinned = typeof n.name === "string";
      for (const [key, current] of [
        ["name", output.name],
        ["topicId", output.topicId],
      ] as const) {
        if (n[key] === undefined) continue;
        if (typeof n[key] !== "string" || !sameName(n[key] as string, current))
          return { action: "replace", deleteFirst: pinned } as const;
      }
      return undefined;
    }),

    // Untagged child of its topic: deleted with it, nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const topicId = output?.topicId ?? olds.topicId;
      const name = output?.name ?? (yield* subscriptionName(id, olds.name));
      const observed = yield* getSubscription(topicId, name);
      return observed === undefined ? undefined : toAttrs(topicId, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, news, olds, output }) {
      yield* ensureRegistered("Microsoft.EventGrid");
      const client = yield* eventGridClient;
      const { topicId } = news;
      const name = news.name ?? output?.name ?? (yield* subscriptionName(id, undefined));
      const desired = desiredSubscription(news);

      const observed = yield* getSubscription(topicId, name);
      // Azure never returns a webhook's query string (it may hold a key): a change to it shows only in the props.
      const webhookChanged =
        news.destination.endpointType === "WebHook" &&
        (olds?.destination as { endpointUrl?: string } | undefined)?.endpointUrl !== news.destination.endpointUrl;
      if (observed !== undefined && !webhookChanged && view(observed, news) === view(desired, news)) {
        return toAttrs(topicId, name, observed);
      }

      // PUT is an upsert.
      const at = scopeOf(topicId);
      const write = at.systemTopic
        ? azure("systemTopicEventSubscriptions.createOrUpdate", () =>
            client.systemTopicEventSubscriptions.beginCreateOrUpdateAndWait(
              at.systemTopic[0],
              at.systemTopic[1],
              name,
              desired,
            ),
          )
        : azure("eventSubscriptions.createOrUpdate", () =>
            client.eventSubscriptions.beginCreateOrUpdateAndWait(at.scope!, name, desired),
          );
      const written = yield* (news.deliveryIdentity === undefined ? write : retryUntilAuthorized(write));
      return toAttrs(topicId, name, written);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* eventGridClient;
      const at = scopeOf(output.topicId);
      yield* ignoreNotFound(
        at.systemTopic
          ? azure("systemTopicEventSubscriptions.delete", () =>
              client.systemTopicEventSubscriptions.beginDeleteAndWait(at.systemTopic[0], at.systemTopic[1], output.name),
            )
          : azure("eventSubscriptions.delete", () => client.eventSubscriptions.beginDeleteAndWait(at.scope!, output.name)),
      );
    }),
  });
