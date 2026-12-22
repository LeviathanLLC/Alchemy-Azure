import type { Topic as SdkTopic, TopicUpdateParameters } from "@azure/arm-eventgrid";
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
import { armDiff } from "../internal/Diff.ts";
import { listOwned } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { identityDiff } from "../internal/IdentityDiff.ts";
import { eventGridClient } from "./Client.ts";

export interface TopicProps {
  /** Resource group to create the topic in. Changing it replaces the topic. */
  resourceGroup: string;
  /** Topic name: 3-50 letters, digits and `-`. Generated when omitted. Changing it replaces the topic. */
  name?: string;
  /**
   * Location of the topic. Changing it replaces the topic.
   * @default the resource group's location
   */
  location?: string;
  /**
   * Schema of the events publishers send. Changing it replaces the topic.
   * @default "EventGridSchema"
   */
  inputSchema?: "EventGridSchema" | "CloudEventSchemaV1_0";
  /** Allow publishing from the public internet. @default "Enabled" */
  publicNetworkAccess?: "Enabled" | "Disabled";
  /**
   * Reject access-key and SAS publishing: publishers then need Entra ID and
   * the `EventGrid Data Sender` role. @default false
   */
  disableLocalAuth?: boolean;
  /** Give the topic a system-assigned identity, e.g. to deliver to destinations with RBAC. @default false */
  systemAssignedIdentity?: boolean;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface TopicAttributes {
  /** Name of the topic. */
  name: string;
  /** Name of the topic (alias of `name`). */
  topicName: string;
  /** ARM ID of the topic: pass it as an event subscription's `topicId`, or use it as a role-assignment scope. */
  topicId: string;
  /** Publishing endpoint, e.g. `https://my-topic.eastus-1.eventgrid.azure.net/api/events`. */
  endpoint: string;
  /** Principal ID of the system-assigned identity, if enabled. */
  principalId: string | undefined;
  /** Resource group of the topic. */
  resourceGroup: string;
  /** Location of the topic. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface Topic extends Resource<
  "Azure.EventGrid.Topic",
  TopicProps,
  TopicAttributes,
  never,
  Providers
> {}

/**
 * An Event Grid custom topic (`Microsoft.EventGrid/topics`): an endpoint
 * your applications publish their own events to, fanned out to event
 * subscriptions.
 *
 * ### Publishing Custom Events
 * **Example:** Topic whose events land in a Service Bus queue
 * ```typescript
 * const orders = yield* Azure.EventGrid.Topic("orders", { resourceGroup, disableLocalAuth: true });
 * yield* Azure.EventGrid.EventSubscription("orders-to-queue", {
 *   topicId: orders.topicId,
 *   destination: { endpointType: "ServiceBusQueue", resourceId: queue.queueId },
 * });
 * ```
 *
 * @resource
 */
export const Topic = Resource<Topic>("Azure.EventGrid.Topic");

/** Generated names avoid the reserved `EventGrid-`/`Microsoft-` prefixes a stack name can produce. */
const topicName = (id: string, name: string | undefined) =>
  name !== undefined
    ? Effect.succeed(name)
    : physicalName(id, undefined, { maxLength: 48 }).pipe(
        Effect.map((n) => (/^(eventgrid|microsoft)-/i.test(n) ? `t-${n}` : n)),
      );

const getTopic = (resourceGroup: string, name: string) =>
  Effect.flatMap(eventGridClient, (client) =>
    orUndefinedIfNotFound(azure("topics.get", () => client.topics.get(resourceGroup, name))),
  );

const toAttrs = (resourceGroup: string, name: string, t: SdkTopic): TopicAttributes => ({
  name,
  topicName: name,
  topicId: t.id!,
  endpoint: t.endpoint ?? "",
  principalId: t.identity?.principalId,
  resourceGroup,
  location: t.location ?? "",
  tags: userTags(t.tags),
});

const hasSystemIdentity = (t: SdkTopic) => String(t.identity?.type ?? "").includes("SystemAssigned");

export const TopicProvider = () =>
  Provider.succeed(Topic, {
    stables: ["name", "topicName", "topicId", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      const replace = armDiff(news, output, olds, ["inputSchema"]);
      return replace ?? (output === undefined ? undefined : identityDiff(news, olds, ["name", "topicName", "topicId", "resourceGroup", "location"]));
    }),

    list: () =>
      listOwned("Microsoft.EventGrid/topics", (r) =>
        getTopic(r.resourceGroup, r.name).pipe(Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o))),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* topicName(id, olds.name));
      const observed = yield* getTopic(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.EventGrid");
      const client = yield* eventGridClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* topicName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const publicNetworkAccess = news.publicNetworkAccess ?? "Enabled";
      const disableLocalAuth = news.disableLocalAuth ?? false;
      const identity = news.systemAssignedIdentity ?? false;

      let observed = yield* getTopic(resourceGroup, name);
      if (observed === undefined) {
        const location = yield* resolveLocation(resourceGroup, news.location, output?.location);
        observed = yield* azure("topics.createOrUpdate", () =>
          client.topics.beginCreateOrUpdateAndWait(resourceGroup, name, {
            location,
            tags,
            inputSchema: news.inputSchema ?? "EventGridSchema",
            publicNetworkAccess,
            disableLocalAuth,
            ...(identity ? { identity: { type: "SystemAssigned" } } : {}),
          }),
        );
      } else {
        const patch: TopicUpdateParameters = {};
        if ((observed.publicNetworkAccess ?? "Enabled") !== publicNetworkAccess)
          patch.publicNetworkAccess = publicNetworkAccess;
        if ((observed.disableLocalAuth ?? false) !== disableLocalAuth) patch.disableLocalAuth = disableLocalAuth;
        if (hasSystemIdentity(observed) !== identity) patch.identity = { type: identity ? "SystemAssigned" : "None" };
        if (tagsDiffer(observed.tags, tags)) patch.tags = tags;
        if (Object.keys(patch).length > 0) {
          yield* azure("topics.update", () => client.topics.beginUpdateAndWait(resourceGroup, name, patch));
          observed = (yield* getTopic(resourceGroup, name)) ?? observed;
        }
      }
      return toAttrs(resourceGroup, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* eventGridClient;
      yield* ignoreNotFound(
        azure("topics.delete", () => client.topics.beginDeleteAndWait(output.resourceGroup, output.name)),
      );
    }),
  });
