import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, isNotFound, orUndefinedIfNotFound, physicalName, sameName } from "../Arm.ts";
import { cosmosClient } from "../Clients.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { type Throughput, throughputMatches, throughputOptions, throughputResource } from "./Throughput.ts";

export interface TableProps {
  /** Resource group of the account. Changing it replaces the table. */
  resourceGroup: string;
  /** Name of the Cosmos DB Table account. Changing it replaces the table. */
  account: string;
  /** Table name (3-63 letters and digits, starting with a letter). Generated when omitted. Changing it replaces the table. */
  name?: string;
  /**
   * The table's provisioned throughput. Omit on serverless accounts.
   */
  throughput?: Throughput;
}

export interface TableAttributes {
  /** Table name. */
  name: string;
  /** ARM ID of the table. */
  tableId: string;
  /** Resource group of the account. */
  resourceGroup: string;
  /** Name of the account. */
  account: string;
}

export interface Table extends Resource<
  "Azure.CosmosDB.Table",
  TableProps,
  TableAttributes,
  never,
  Providers
> {}

/**
 * A table of an Azure Cosmos DB for Table account (`.../databaseAccounts/tables`). Table clients use
 * the account's `apiEndpoint`.
 *
 * ### Creating a Table
 * **Example:** A table in a serverless Table account
 * ```typescript
 * const orders = yield* Azure.CosmosDB.Table("orders", { resourceGroup, account: tables.accountName });
 * ```
 *
 * @resource
 */
export const Table = Resource<Table>("Azure.CosmosDB.Table");

const resourceName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 63, alphanumeric: true });

const getTable = (resourceGroup: string, account: string, name: string) =>
  Effect.flatMap(cosmosClient, (client) =>
    orUndefinedIfNotFound(azure("tableResources.getTable", () => client.tableResources.getTable(resourceGroup, account, name))),
  );

/** Current throughput, or undefined when it has none of its own (serverless, or shared). */
const getThroughput = (resourceGroup: string, account: string, name: string) =>
  Effect.flatMap(cosmosClient, (client) =>
    azure("tableResources.getTableThroughput", () => client.tableResources.getTableThroughput(resourceGroup, account, name)),
  ).pipe(
    Effect.map((t) => t.resource),
    Effect.catchIf(
      (e) => isNotFound(e) || e.statusCode === 400,
      () => Effect.succeed(undefined),
    ),
  );

const toAttrs = (resourceGroup: string, account: string, name: string, id: string): TableAttributes => ({
  name,
  tableId: id,
  resourceGroup,
  account,
});

export const TableProvider = () =>
  Provider.succeed(Table, {
    stables: ["name", "tableId", "resourceGroup", "account"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      for (const [key, current] of [
        ["name", output.name],
        ["resourceGroup", output.resourceGroup],
        ["account", output.account],
      ] as const) {
        if (n[key] === undefined) continue;
        if (typeof n[key] !== "string" || !sameName(n[key] as string, current))
          return { action: "replace", deleteFirst: typeof n.name === "string" } as const;
      }
      return undefined;
    }),

    // Untagged child resource: deleted with its account, nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const account = output?.account ?? olds.account;
      const name = output?.name ?? (yield* resourceName(id, olds.name));
      const observed = yield* getTable(resourceGroup, account, name);
      return observed === undefined ? undefined : toAttrs(resourceGroup, account, name, observed.id!);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* cosmosClient;
      const { resourceGroup, account } = news;
      const name = news.name ?? output?.name ?? (yield* resourceName(id, undefined));

      let observed = yield* getTable(resourceGroup, account, name);
      if (observed === undefined) {
        observed = yield* azure("tableResources.createUpdateTable", () =>
          client.tableResources.createUpdateTable(resourceGroup, account, name, {
            resource: { id: name },
            options: throughputOptions(news.throughput),
          }),
        );
      } else if (news.throughput !== undefined) {
        const current = yield* getThroughput(resourceGroup, account, name);
        if (!throughputMatches(current, news.throughput)) {
          yield* azure("tableResources.updateTableThroughput", () =>
            client.tableResources.updateTableThroughput(resourceGroup, account, name, {
              resource: throughputResource(news.throughput!),
            }),
          );
        }
      }
      return toAttrs(resourceGroup, account, name, observed.id!);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* cosmosClient;
      yield* ignoreNotFound(
        azure("tableResources.deleteTable", () => client.tableResources.deleteTable(output.resourceGroup, output.account, output.name)),
      );
    }),
  });
