import type { FirewallRule as SdkFirewallRule } from "@azure/arm-postgresql-flexible";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, orUndefinedIfNotFound, physicalName } from "../Arm.ts";
import type { Providers } from "../Providers.ts";
import { postgresClient } from "./Client.ts";
import { childDiff } from "../Sql/internal.ts";
import { listNone } from "../internal/List.ts";

export interface FirewallRuleProps {
  /** Resource group of the server. Changing it replaces the rule. */
  resourceGroup: string;
  /** Name of the server (`server.serverName`). Changing it replaces the rule. */
  server: string;
  /** Rule name (1-80 letters, digits, `-` and `_`). Generated when omitted. Changing it replaces the rule. */
  name?: string;
  /**
   * First IPv4 address of the allowed range. `0.0.0.0` with an
   * `endIpAddress` of `0.0.0.0` means "allow Azure services" (any Azure
   * client, from any tenant).
   */
  startIpAddress: string;
  /** Last IPv4 address of the allowed range. @default startIpAddress */
  endIpAddress?: string;
}

export interface FirewallRuleAttributes {
  /** Name of the rule. */
  name: string;
  /** ARM ID of the rule. */
  firewallRuleId: string;
  /** Resource group of the server. */
  resourceGroup: string;
  /** Name of the server. */
  server: string;
  /** First allowed address. */
  startIpAddress: string;
  /** Last allowed address. */
  endIpAddress: string;
}

export interface FirewallRule extends Resource<
  "Azure.PostgreSQL.FirewallRule",
  FirewallRuleProps,
  FirewallRuleAttributes,
  never,
  Providers
> {}

/**
 * An IPv4 firewall rule on a PostgreSQL flexible server
 * (`Microsoft.DBforPostgreSQL/flexibleServers/firewallRules`). Requires the
 * server's `publicNetworkAccess` to be `"Enabled"`.
 *
 * ### Creating a Firewall Rule
 * **Example:** Allow one office address
 * ```typescript
 * yield* Azure.PostgreSQL.FirewallRule("office", {
 *   resourceGroup: pg.resourceGroup,
 *   server: pg.serverName,
 *   startIpAddress: "203.0.113.10",
 * });
 * ```
 *
 * **Example:** Allow Azure services (0.0.0.0 - 0.0.0.0)
 * ```typescript
 * yield* Azure.PostgreSQL.FirewallRule("azure-services", {
 *   resourceGroup: pg.resourceGroup,
 *   server: pg.serverName,
 *   startIpAddress: "0.0.0.0",
 *   endIpAddress: "0.0.0.0",
 * });
 * ```
 *
 * @resource
 */
export const FirewallRule = Resource<FirewallRule>("Azure.PostgreSQL.FirewallRule");

const ruleName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 80 });

const getRule = (resourceGroup: string, server: string, name: string) =>
  Effect.flatMap(postgresClient, (client) =>
    orUndefinedIfNotFound(azure("firewallRules.get", () => client.firewallRules.get(resourceGroup, server, name))),
  );

const toAttrs = (resourceGroup: string, server: string, name: string, rule: SdkFirewallRule): FirewallRuleAttributes => ({
  name,
  firewallRuleId: rule.id!,
  resourceGroup,
  server,
  startIpAddress: rule.startIpAddress,
  endIpAddress: rule.endIpAddress,
});

export const FirewallRuleProvider = () =>
  Provider.succeed(FirewallRule, {
    stables: ["name", "firewallRuleId", "resourceGroup", "server"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return childDiff(news, olds, output, ["name", "resourceGroup", "server"]);
    }),

    // Untagged child resource: deleted with its parent, nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const server = output?.server ?? olds.server;
      const name = output?.name ?? (yield* ruleName(id, olds.name));
      const observed = yield* getRule(resourceGroup, server, name);
      return observed === undefined ? undefined : toAttrs(resourceGroup, server, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* postgresClient;
      const { resourceGroup, server, startIpAddress } = news;
      const endIpAddress = news.endIpAddress ?? startIpAddress;
      const name = news.name ?? output?.name ?? (yield* ruleName(id, undefined));
      const observed = yield* getRule(resourceGroup, server, name);
      if (observed?.startIpAddress === startIpAddress && observed.endIpAddress === endIpAddress) {
        return toAttrs(resourceGroup, server, name, observed);
      }
      const rule = yield* azure("firewallRules.createOrUpdate", () =>
        client.firewallRules.createOrUpdate(resourceGroup, server, name, { startIpAddress, endIpAddress }),
      );
      return toAttrs(resourceGroup, server, name, rule);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* postgresClient;
      yield* ignoreNotFound(
        azure("firewallRules.delete", () => client.firewallRules.delete(output.resourceGroup, output.server, output.name)),
      );
    }),
  });
