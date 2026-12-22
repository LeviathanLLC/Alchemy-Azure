import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { isResolved } from "alchemy/Diff";
import * as Effect from "effect/Effect";
import { azure, hasCode, ignoreNotFound, orUndefinedIfNotFound, physicalName, retryWhile, sameName } from "../Arm.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { redisCacheClient } from "./Client.ts";

export interface FirewallRuleProps {
  /** Resource group of the cache. Changing it replaces the rule. */
  resourceGroup: string;
  /** Name of the `Azure.Cache.Redis` cache. Changing it replaces the rule. */
  redis: string;
  /** Rule name: letters, digits and `_`. Generated when omitted. Changing it replaces the rule. */
  name?: string;
  /** First IPv4 address of the allowed range. */
  startIp: string;
  /** Last IPv4 address of the allowed range. */
  endIp: string;
}

export interface FirewallRuleAttributes {
  /** Name of the rule. */
  name: string;
  /** ARM ID of the rule. */
  firewallRuleId: string;
  /** Resource group of the cache. */
  resourceGroup: string;
  /** Name of the cache. */
  redis: string;
}

export interface FirewallRule extends Resource<
  "Azure.Cache.FirewallRule",
  FirewallRuleProps,
  FirewallRuleAttributes,
  never,
  Providers
> {}

/**
 * An IP range allowed to reach a classic `Azure.Cache.Redis` cache. Once a
 * cache has any rule, only the listed ranges can connect.
 *
 * ### Allowing an address range
 * **Example:** Office network
 * ```typescript
 * yield* Azure.Cache.FirewallRule("office", {
 *   resourceGroup: group.resourceGroupName,
 *   redis: cache.redisName,
 *   startIp: "203.0.113.0",
 *   endIp: "203.0.113.255",
 * });
 * ```
 *
 * @resource
 */
export const FirewallRule = Resource<FirewallRule>("Azure.Cache.FirewallRule");

const ruleName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 60, alphanumeric: true });

/** The cache still provisioning or updating rejects rule changes for a while. */
const retryBusy = retryWhile(
  (e) => e.statusCode === 409 || hasCode("Conflict", "AnotherOperationInProgress")(e),
  { times: 60, spacing: "30 seconds" },
);

export const FirewallRuleProvider = () =>
  Provider.succeed(FirewallRule, {
    stables: ["name", "firewallRuleId", "resourceGroup", "redis"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      const pinned = typeof n.name === "string";
      for (const [key, current] of [
        ["name", output.name],
        ["resourceGroup", output.resourceGroup],
        ["redis", output.redis],
      ] as const) {
        if (n[key] === undefined) continue;
        if (!isResolved(n[key]) || !sameName(n[key] as string, current))
          return { action: "replace", deleteFirst: pinned } as const;
      }
      return undefined;
    }),

    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const redis = output?.redis ?? olds.redis;
      const name = output?.name ?? (yield* ruleName(id, olds.name));
      const client = yield* redisCacheClient;
      const observed = yield* orUndefinedIfNotFound(
        azure("firewallRules.get", () => client.firewallRules.get(resourceGroup, redis, name)),
      );
      return observed === undefined ? undefined : { name, firewallRuleId: observed.id!, resourceGroup, redis };
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* redisCacheClient;
      const { resourceGroup, redis } = news;
      const name = news.name ?? output?.name ?? (yield* ruleName(id, undefined));
      const observed = yield* orUndefinedIfNotFound(
        azure("firewallRules.get", () => client.firewallRules.get(resourceGroup, redis, name)),
      );
      if (observed !== undefined && observed.startIP === news.startIp && observed.endIP === news.endIp) {
        return { name, firewallRuleId: observed.id!, resourceGroup, redis };
      }
      const rule = yield* azure("firewallRules.createOrUpdate", () =>
        client.firewallRules.createOrUpdate(resourceGroup, redis, name, { startIP: news.startIp, endIP: news.endIp }),
      ).pipe(retryBusy);
      return { name, firewallRuleId: rule.id!, resourceGroup, redis };
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* redisCacheClient;
      yield* ignoreNotFound(
        azure("firewallRules.delete", () => client.firewallRules.delete(output.resourceGroup, output.redis, output.name)),
      ).pipe(retryBusy);
    }),
  });
