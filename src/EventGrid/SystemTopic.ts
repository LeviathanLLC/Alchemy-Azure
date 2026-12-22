import type { SystemTopic as SdkSystemTopic, SystemTopicUpdateParameters } from "@azure/arm-eventgrid";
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

export interface SystemTopicProps {
  /** Resource group to create the system topic in. Changing it replaces the topic. */
  resourceGroup: string;
  /** Topic name: 3-128 letters, digits and `-`. Generated when omitted. Changing it replaces the topic. */
  name?: string;
  /**
   * ARM ID of the Azure resource whose events the topic carries: a storage
   * account, Key Vault, resource group, subscription, ... Azure allows one
   * system topic per source. Changing it replaces the topic.
   */
  source: string;
  /**
   * Event source type, e.g. `"Microsoft.Storage.StorageAccounts"`,
   * `"Microsoft.KeyVault.vaults"`, `"Microsoft.Resources.ResourceGroups"`.
   * Changing it replaces the topic.
   */
  topicType: string;
  /**
   * Location: the source's region, or `"global"` for subscriptions and
   * resource groups. Changing it replaces the topic.
   * @default `"global"` for subscription and resource group sources, else the resource group's location
   */
  location?: string;
  /** Give the topic a system-assigned identity, e.g. to deliver to destinations with RBAC. @default false */
  systemAssignedIdentity?: boolean;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface SystemTopicAttributes {
  /** Name of the system topic. */
  name: string;
  /** Name of the system topic (alias of `name`). */
  systemTopicName: string;
  /** ARM ID of the system topic: pass it as an event subscription's `topicId`. */
  systemTopicId: string;
  /** Principal ID of the system-assigned identity, if enabled. */
  principalId: string | undefined;
  /** Resource group of the system topic. */
  resourceGroup: string;
  /** Location of the system topic. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface SystemTopic extends Resource<
  "Azure.EventGrid.SystemTopic",
  SystemTopicProps,
  SystemTopicAttributes,
  never,
  Providers
> {}

/**
 * An Event Grid system topic (`Microsoft.EventGrid/systemTopics`): the events
 * an Azure service raises about one of its resources, such as blobs created
 * in a storage account or secrets nearing expiry in a Key Vault.
 *
 * ### Reacting to Blob Uploads
 * **Example:** Storage events delivered to a queue
 * ```typescript
 * const events = yield* Azure.EventGrid.SystemTopic("uploads", {
 *   resourceGroup,
 *   source: storage.storageAccountId,
 *   topicType: "Microsoft.Storage.StorageAccounts",
 * });
 * yield* Azure.EventGrid.EventSubscription("blob-created", {
 *   topicId: events.systemTopicId,
 *   includedEventTypes: ["Microsoft.Storage.BlobCreated"],
 *   destination: { endpointType: "ServiceBusQueue", resourceId: queue.queueId },
 * });
 * ```
 *
 * @resource
 */
export const SystemTopic = Resource<SystemTopic>("Azure.EventGrid.SystemTopic");

const systemTopicName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 128 });

const GLOBAL_TYPES = ["microsoft.resources.subscriptions", "microsoft.resources.resourcegroups"];

const getSystemTopic = (resourceGroup: string, name: string) =>
  Effect.flatMap(eventGridClient, (client) =>
    orUndefinedIfNotFound(azure("systemTopics.get", () => client.systemTopics.get(resourceGroup, name))),
  );

const toAttrs = (resourceGroup: string, name: string, t: SdkSystemTopic): SystemTopicAttributes => ({
  name,
  systemTopicName: name,
  systemTopicId: t.id!,
  principalId: t.identity?.principalId,
  resourceGroup,
  location: t.location ?? "",
  tags: userTags(t.tags),
});

const hasSystemIdentity = (t: SdkSystemTopic) => String(t.identity?.type ?? "").includes("SystemAssigned");

export const SystemTopicProvider = () =>
  Provider.succeed(SystemTopic, {
    stables: ["name", "systemTopicName", "systemTopicId", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      const replace = armDiff(news, output, olds, ["source", "topicType"]);
      return replace ?? (output === undefined ? undefined : identityDiff(news, olds, ["name", "systemTopicName", "systemTopicId", "resourceGroup", "location"]));
    }),

    list: () =>
      listOwned("Microsoft.EventGrid/systemTopics", (r) =>
        getSystemTopic(r.resourceGroup, r.name).pipe(Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o))),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* systemTopicName(id, olds.name));
      const observed = yield* getSystemTopic(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.EventGrid");
      const client = yield* eventGridClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* systemTopicName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const identity = news.systemAssignedIdentity ?? false;

      let observed = yield* getSystemTopic(resourceGroup, name);
      if (observed === undefined) {
        const location = GLOBAL_TYPES.includes(news.topicType.toLowerCase())
          ? (news.location ?? "global")
          : yield* resolveLocation(resourceGroup, news.location, output?.location);
        observed = yield* azure("systemTopics.createOrUpdate", () =>
          client.systemTopics.beginCreateOrUpdateAndWait(resourceGroup, name, {
            location,
            tags,
            source: news.source,
            topicType: news.topicType,
            ...(identity ? { identity: { type: "SystemAssigned" } } : {}),
          }),
        );
      } else {
        const patch: SystemTopicUpdateParameters = {};
        if (hasSystemIdentity(observed) !== identity) patch.identity = { type: identity ? "SystemAssigned" : "None" };
        if (tagsDiffer(observed.tags, tags)) patch.tags = tags;
        if (Object.keys(patch).length > 0) {
          yield* azure("systemTopics.update", () => client.systemTopics.beginUpdateAndWait(resourceGroup, name, patch));
          observed = (yield* getSystemTopic(resourceGroup, name)) ?? observed;
        }
      }
      return toAttrs(resourceGroup, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* eventGridClient;
      yield* ignoreNotFound(
        azure("systemTopics.delete", () => client.systemTopics.beginDeleteAndWait(output.resourceGroup, output.name)),
      );
    }),
  });
