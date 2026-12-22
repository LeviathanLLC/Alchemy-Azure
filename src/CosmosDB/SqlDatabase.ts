import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, isNotFound, orUndefinedIfNotFound, physicalName, sameName } from "../Arm.ts";
import { cosmosClient } from "../Clients.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { type Throughput, throughputMatches, throughputOptions, throughputResource } from "./Throughput.ts";

export interface SqlDatabaseProps {
  /** Resource group of the account. Changing it replaces the database. */
  resourceGroup: string;
  /** Name of the Cosmos DB account. Changing it replaces the database. */
  account: string;
  /** Database name. Generated when omitted. Changing it replaces the database. */
  name?: string;
  /**
   * Throughput shared by the database's containers. Omit on serverless
   * accounts, or to give each container its own.
   */
  throughput?: Throughput;
}

export interface SqlDatabaseAttributes {
  /** Database name: what the SDK's `client.database(name)` takes. */
  name: string;
  /** ARM ID of the database. */
  databaseId: string;
  /** Resource group of the account. */
  resourceGroup: string;
  /** Name of the account. */
  account: string;
}

export interface SqlDatabase extends Resource<
  "Azure.CosmosDB.SqlDatabase",
  SqlDatabaseProps,
  SqlDatabaseAttributes,
  never,
  Providers
> {}

/**
 * A Cosmos DB for NoSQL database (`.../databaseAccounts/sqlDatabases`).
 *
 * ### Creating a Database
 * **Example:** A database in a serverless account
 * ```typescript
 * const db = yield* Azure.CosmosDB.SqlDatabase("app", { resourceGroup, account: cosmos.accountName });
 * ```
 *
 * @resource
 */
export const SqlDatabase = Resource<SqlDatabase>("Azure.CosmosDB.SqlDatabase");

const databaseName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 255 });

const getDatabase = (resourceGroup: string, account: string, name: string) =>
  Effect.flatMap(cosmosClient, (client) =>
    orUndefinedIfNotFound(azure("sqlResources.getSqlDatabase", () => client.sqlResources.getSqlDatabase(resourceGroup, account, name))),
  );

/** Current throughput, or undefined when the database has none of its own (404 on serverless/unshared). */
const getThroughput = (resourceGroup: string, account: string, name: string) =>
  Effect.flatMap(cosmosClient, (client) =>
    azure("sqlResources.getSqlDatabaseThroughput", () =>
      client.sqlResources.getSqlDatabaseThroughput(resourceGroup, account, name),
    ),
  ).pipe(
    Effect.map((t) => t.resource),
    Effect.catchIf(
      (e) => isNotFound(e) || e.statusCode === 400,
      () => Effect.succeed(undefined),
    ),
  );

const toAttrs = (resourceGroup: string, account: string, name: string, id: string): SqlDatabaseAttributes => ({
  name,
  databaseId: id,
  resourceGroup,
  account,
});

export const SqlDatabaseProvider = () =>
  Provider.succeed(SqlDatabase, {
    stables: ["name", "databaseId", "resourceGroup", "account"],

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
      const name = output?.name ?? (yield* databaseName(id, olds.name));
      const observed = yield* getDatabase(resourceGroup, account, name);
      return observed === undefined ? undefined : toAttrs(resourceGroup, account, name, observed.id!);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* cosmosClient;
      const { resourceGroup, account } = news;
      const name = news.name ?? output?.name ?? (yield* databaseName(id, undefined));

      let observed = yield* getDatabase(resourceGroup, account, name);
      if (observed === undefined) {
        observed = yield* azure("sqlResources.createUpdateSqlDatabase", () =>
          client.sqlResources.createUpdateSqlDatabase(resourceGroup, account, name, {
            resource: { id: name },
            options: throughputOptions(news.throughput),
          }),
        );
      } else if (news.throughput !== undefined) {
        const current = yield* getThroughput(resourceGroup, account, name);
        if (!throughputMatches(current, news.throughput)) {
          yield* azure("sqlResources.updateSqlDatabaseThroughput", () =>
            client.sqlResources.updateSqlDatabaseThroughput(resourceGroup, account, name, {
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
        azure("sqlResources.deleteSqlDatabase", () =>
          client.sqlResources.deleteSqlDatabase(output.resourceGroup, output.account, output.name),
        ),
      );
    }),
  });
