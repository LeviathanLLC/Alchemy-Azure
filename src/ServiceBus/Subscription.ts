import type { Rule, SBSubscription } from "@azure/arm-servicebus";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, orUndefinedIfNotFound, physicalName, sameName } from "../Arm.ts";
import { serviceBusClient } from "../Clients.ts";
import type { Providers } from "../Providers.ts";
import { listNone } from "../internal/List.ts";

/** Message properties a correlation filter matches exactly (all that are set must match). */
export interface CorrelationFilter {
  correlationId?: string;
  messageId?: string;
  to?: string;
  replyTo?: string;
  /** The message's subject (`label` in the ARM API). */
  subject?: string;
  sessionId?: string;
  replyToSessionId?: string;
  contentType?: string;
  /** Application properties to match. */
  properties?: Record<string, string>;
}

/** A subscription rule: a filter that selects messages, and an optional action that edits them. */
export type SubscriptionRule = {
  /** Rule name (1-50 characters), unique in the subscription. */
  name: string;
  /** SQL-92 expression over message properties applied to matched messages, e.g. `SET priority = 'high'`. */
  action?: string;
} & (
  | {
      /** SQL-92 filter over message properties, e.g. `region = 'eu' AND amount > 100`. */
      sqlFilter: string;
      correlationFilter?: never;
    }
  | {
      /** Cheaper exact-match filter on system and application properties. */
      correlationFilter: CorrelationFilter;
      sqlFilter?: never;
    }
);

export interface SubscriptionProps {
  /** Resource group of the namespace. Changing it replaces the subscription. */
  resourceGroup: string;
  /** Name of the namespace. Changing it replaces the subscription. */
  namespace: string;
  /** Name of the topic. Changing it replaces the subscription. */
  topic: string;
  /** Subscription name (1-50 characters). Generated when omitted. Changing it replaces the subscription. */
  name?: string;
  /** Deliveries before a message is dead-lettered. @default 10 */
  maxDeliveryCount?: number;
  /** ISO 8601 peek-lock duration, at most 5 minutes. @default "PT1M" */
  lockDuration?: string;
  /** ISO 8601 message time to live. @default the topic's */
  defaultMessageTimeToLive?: string;
  /** Move expired messages to the dead-letter queue. @default false */
  deadLetteringOnMessageExpiration?: boolean;
  /** Dead-letter messages whose filter evaluation fails. @default true */
  deadLetteringOnFilterEvaluationExceptions?: boolean;
  /** Require sessions (ordered, grouped processing). Changing it replaces the subscription. @default false */
  requiresSession?: boolean;
  /** Batch server-side store operations. @default true */
  enableBatchedOperations?: boolean;
  /** Queue or topic (in the same namespace) to forward every message to. */
  forwardTo?: string;
  /** Queue or topic (in the same namespace) to forward dead-lettered messages to. */
  forwardDeadLetteredMessagesTo?: string;
  /**
   * The subscription's rules, which are then exactly these: Azure's implicit
   * `$Default` rule (match everything) is removed unless you list a rule
   * named `$Default`. A message is delivered when any rule matches.
   * @default Azure's `$Default` rule, left as it is
   */
  rules?: SubscriptionRule[];
}

export interface SubscriptionAttributes {
  /** Name of the subscription. */
  name: string;
  /** Name of the subscription (alias of `name`). */
  subscriptionName: string;
  /** ARM ID of the subscription: use it as a role-assignment scope. */
  subscriptionResourceId: string;
  /** Resource group of the namespace. */
  resourceGroup: string;
  /** Name of the namespace. */
  namespace: string;
  /** Name of the topic. */
  topic: string;
  /** Names of the subscription's rules. */
  ruleNames: string[];
}

export interface Subscription extends Resource<
  "Azure.ServiceBus.Subscription",
  SubscriptionProps,
  SubscriptionAttributes,
  never,
  Providers
> {}

/**
 * A subscription to a Service Bus {@link Topic}: a queue-like copy of every
 * message that matches one of its rules.
 *
 * Subscriptions carry no tags, so an existing subscription with the same name
 * is adopted silently. Deleting a subscription deletes its messages.
 *
 * ### Creating a Subscription
 * **Example:** Only EU orders over 100, dead-lettering expired messages
 * ```typescript
 * const euOrders = yield* Azure.ServiceBus.Subscription("eu-orders", {
 *   resourceGroup: bus.resourceGroup,
 *   namespace: bus.namespaceName,
 *   topic: orders.topicName,
 *   deadLetteringOnMessageExpiration: true,
 *   rules: [{ name: "eu-large", sqlFilter: "region = 'eu' AND amount > 100" }],
 * });
 * ```
 *
 * @resource
 */
export const Subscription = Resource<Subscription>("Azure.ServiceBus.Subscription");

const subscriptionName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 50, lowercase: true });

const getSubscription = (resourceGroup: string, namespace: string, topic: string, name: string) =>
  Effect.flatMap(serviceBusClient, (client) =>
    orUndefinedIfNotFound(
      azure("subscriptions.get", () => client.subscriptions.get(resourceGroup, namespace, topic, name)),
    ),
  );

const listRules = (resourceGroup: string, namespace: string, topic: string, name: string) =>
  Effect.flatMap(serviceBusClient, (client) =>
    azure("rules.listBySubscriptions", async () => {
      const rules: Rule[] = [];
      for await (const rule of client.rules.listBySubscriptions(resourceGroup, namespace, topic, name)) rules.push(rule);
      return rules;
    }),
  );

const desiredSubscription = (news: SubscriptionProps): SBSubscription => ({
  maxDeliveryCount: news.maxDeliveryCount ?? 10,
  lockDuration: news.lockDuration ?? "PT1M",
  deadLetteringOnMessageExpiration: news.deadLetteringOnMessageExpiration ?? false,
  deadLetteringOnFilterEvaluationExceptions: news.deadLetteringOnFilterEvaluationExceptions ?? true,
  requiresSession: news.requiresSession ?? false,
  enableBatchedOperations: news.enableBatchedOperations ?? true,
  ...(news.defaultMessageTimeToLive ? { defaultMessageTimeToLive: news.defaultMessageTimeToLive } : {}),
  ...(news.forwardTo ? { forwardTo: news.forwardTo } : {}),
  ...(news.forwardDeadLetteredMessagesTo ? { forwardDeadLetteredMessagesTo: news.forwardDeadLetteredMessagesTo } : {}),
});

const FORWARDS = ["forwardTo", "forwardDeadLetteredMessagesTo"] as const;

const subscriptionInSync = (observed: SBSubscription, desired: SBSubscription) =>
  (Object.keys(desired) as Array<keyof SBSubscription>)
    .filter((key) => !(FORWARDS as readonly string[]).includes(key))
    .every((key) => observed[key] === desired[key]) &&
  // Forwarding targets are entity names: compare case-insensitively, unset as empty.
  FORWARDS.every((key) => (observed[key] ?? "").toLowerCase() === (desired[key] ?? "").toLowerCase());

const toSdkRule = (rule: SubscriptionRule): Rule => {
  const c = rule.correlationFilter;
  return {
    ...(c !== undefined
      ? {
          filterType: "CorrelationFilter",
          correlationFilter: {
            correlationId: c.correlationId,
            messageId: c.messageId,
            to: c.to,
            replyTo: c.replyTo,
            label: c.subject,
            sessionId: c.sessionId,
            replyToSessionId: c.replyToSessionId,
            contentType: c.contentType,
            properties: c.properties,
          },
        }
      : { filterType: "SqlFilter", sqlFilter: { sqlExpression: rule.sqlFilter } }),
    ...(rule.action ? { action: { sqlExpression: rule.action } } : {}),
  };
};

/** What a rule does, as comparable text: filter kind, its values and the action. */
const ruleView = (rule: Rule) => {
  const c = rule.correlationFilter;
  return JSON.stringify({
    type: rule.filterType,
    sql: rule.filterType === "SqlFilter" ? (rule.sqlFilter?.sqlExpression ?? "") : "",
    correlation:
      rule.filterType === "CorrelationFilter"
        ? [
            c?.correlationId ?? "",
            c?.messageId ?? "",
            c?.to ?? "",
            c?.replyTo ?? "",
            c?.label ?? "",
            c?.sessionId ?? "",
            c?.replyToSessionId ?? "",
            c?.contentType ?? "",
            Object.entries(c?.properties ?? {}).sort(),
          ]
        : [],
    action: rule.action?.sqlExpression ?? "",
  });
};

const toAttrs = (
  resourceGroup: string,
  namespace: string,
  topic: string,
  name: string,
  subscription: SBSubscription,
  ruleNames: string[],
): SubscriptionAttributes => ({
  name,
  subscriptionName: name,
  subscriptionResourceId: subscription.id!,
  resourceGroup,
  namespace,
  topic,
  ruleNames: [...ruleNames].sort(),
});

export const SubscriptionProvider = () =>
  Provider.succeed(Subscription, {
    stables: ["name", "subscriptionName", "subscriptionResourceId", "resourceGroup", "namespace", "topic"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      const pinned = typeof n.name === "string";
      for (const [key, current] of [
        ["name", output.name],
        ["resourceGroup", output.resourceGroup],
        ["namespace", output.namespace],
        ["topic", output.topic],
      ] as const) {
        if (n[key] === undefined) continue;
        if (typeof n[key] !== "string" || !sameName(n[key] as string, current))
          return { action: "replace", deleteFirst: pinned } as const;
      }
      if (isResolved(n.requiresSession) && (n.requiresSession ?? false) !== (olds?.requiresSession ?? false))
        return { action: "replace", deleteFirst: pinned } as const;
      return undefined;
    }),

    // Untagged child resource: deleted with its parent, nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const namespace = output?.namespace ?? olds.namespace;
      const topic = output?.topic ?? olds.topic;
      const name = output?.name ?? (yield* subscriptionName(id, olds.name));
      const observed = yield* getSubscription(resourceGroup, namespace, topic, name);
      if (observed === undefined) return undefined;
      const rules = yield* listRules(resourceGroup, namespace, topic, name);
      return toAttrs(resourceGroup, namespace, topic, name, observed, rules.map((r) => r.name!));
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* serviceBusClient;
      const { resourceGroup, namespace, topic } = news;
      const name = news.name ?? output?.name ?? (yield* subscriptionName(id, undefined));
      const desired = desiredSubscription(news);

      let observed = yield* getSubscription(resourceGroup, namespace, topic, name);
      if (observed === undefined || !subscriptionInSync(observed, desired)) {
        // PUT is an upsert; a new subscription gets Azure's `$Default` (match all) rule.
        observed = yield* azure("subscriptions.createOrUpdate", () =>
          client.subscriptions.createOrUpdate(resourceGroup, namespace, topic, name, desired),
        );
      }

      let rules = yield* listRules(resourceGroup, namespace, topic, name);
      if (news.rules !== undefined) {
        const current = new Map(rules.map((r) => [r.name!.toLowerCase(), r]));
        const wanted = new Set(news.rules.map((r) => r.name.toLowerCase()));
        // Add and update first, so the subscription never matches nothing in between.
        for (const rule of news.rules) {
          const body = toSdkRule(rule);
          const existing = current.get(rule.name.toLowerCase());
          if (existing !== undefined && ruleView(existing) === ruleView(body)) continue;
          yield* azure("rules.createOrUpdate", () =>
            client.rules.createOrUpdate(resourceGroup, namespace, topic, name, rule.name, body),
          );
        }
        for (const rule of rules) {
          if (wanted.has(rule.name!.toLowerCase())) continue;
          yield* ignoreNotFound(
            azure("rules.delete", () => client.rules.delete(resourceGroup, namespace, topic, name, rule.name!)),
          );
        }
        rules = news.rules.map((r) => ({ name: r.name }));
      }
      return toAttrs(resourceGroup, namespace, topic, name, observed, rules.map((r) => r.name!));
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* serviceBusClient;
      yield* ignoreNotFound(
        azure("subscriptions.delete", () =>
          client.subscriptions.delete(output.resourceGroup, output.namespace, output.topic, output.name),
        ),
      );
    }),
  });
