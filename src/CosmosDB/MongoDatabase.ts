import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, isNotFound, orUndefinedIfNotFound, physicalName, sameName } from "../Arm.ts";
import { cosmosClient } from "../Clients.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { type Throughput, throughputMatches, throughputOptions, throughputResource } from "./Throughput.ts";

export interface MongoDatabaseProps {
  /** Resource group of the account. Changing it replaces the database. */
  resourceGroup: string;
  /** Name of the Cosmos DB MongoDB account. Changing it replaces the database. */
  account: string;
  /**
   * Database name: up to 63 characters, none of `/`, `\`, `.`, space, `"` or `$`.
   * `<database>.<collection>` may not exceed 120 bytes, so generated names
   * stay under 40. Generated when omitted. Changing it replaces the database.
   */
  name?: string;
  /**
   * Throughput shared by the database's collections. Omit on serverless accounts.
   */
  throughput?: Throughput;
}

export interface MongoDatabaseAttributes {
  /** Database name. */
  name: string;
  /** ARM ID of the database. */
  databaseId: string;
  /** Resource group of the account. */
  resourceGroup: string;
  /** Name of the account. */
  account: string;
}

export interface MongoDatabase extends Resource<
  "Azure.CosmosDB.MongoDatabase",
  MongoDatabaseProps,
  MongoDatabaseAttributes,
  never,
  Providers
> {}

/**
 * A database of an Azure Cosmos DB for MongoDB (RU) account (`.../databaseAccounts/mongodbDatabases`).
 *
 * ### Creating a Database
 * **Example:** A database in a serverless MongoDB account
 * ```typescript
 * const db = yield* Azure.CosmosDB.MongoDatabase("app", { resourceGroup, account: mongo.accountName });
 * ```
 *
 * @resource
 */
export const MongoDatabase = Resource<MongoDatabase>("Azure.CosmosDB.MongoDatabase");

const resourceName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 40 });

const getMongoDatabase = (resourceGroup: string, account: string, name: string) =>
  Effect.flatMap(cosmosClient, (client) =>
    orUndefinedIfNotFound(azure("mongoDBResources.getMongoDBDatabase", () => client.mongoDBResources.getMongoDBDatabase(resourceGroup, account, name))),
  );

/** Current throughput, or undefined when it has none of its own (serverless, or shared). */
const getThroughput = (resourceGroup: string, account: string, name: string) =>
  Effect.flatMap(cosmosClient, (client) =>
    azure("mongoDBResources.getMongoDBDatabaseThroughput", () => client.mongoDBResources.getMongoDBDatabaseThroughput(resourceGroup, account, name)),
  ).pipe(
    Effect.map((t) => t.resource),
    Effect.catchIf(
      (e) => isNotFound(e) || e.statusCode === 400,
      () => Effect.succeed(undefined),
    ),
  );

const toAttrs = (resourceGroup: string, account: string, name: string, id: string): MongoDatabaseAttributes => ({
  name,
  databaseId: id,
  resourceGroup,
  account,
});

export const MongoDatabaseProvider = () =>
  Provider.succeed(MongoDatabase, {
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
      const name = output?.name ?? (yield* resourceName(id, olds.name));
      const observed = yield* getMongoDatabase(resourceGroup, account, name);
      return observed === undefined ? undefined : toAttrs(resourceGroup, account, name, observed.id!);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* cosmosClient;
      const { resourceGroup, account } = news;
      const name = news.name ?? output?.name ?? (yield* resourceName(id, undefined));

      let observed = yield* getMongoDatabase(resourceGroup, account, name);
      if (observed === undefined) {
        observed = yield* azure("mongoDBResources.createUpdateMongoDBDatabase", () =>
          client.mongoDBResources.createUpdateMongoDBDatabase(resourceGroup, account, name, {
            resource: { id: name },
            options: throughputOptions(news.throughput),
          }),
        );
      } else if (news.throughput !== undefined) {
        const current = yield* getThroughput(resourceGroup, account, name);
        if (!throughputMatches(current, news.throughput)) {
          yield* azure("mongoDBResources.updateMongoDBDatabaseThroughput", () =>
            client.mongoDBResources.updateMongoDBDatabaseThroughput(resourceGroup, account, name, {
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
        azure("mongoDBResources.deleteMongoDBDatabase", () => client.mongoDBResources.deleteMongoDBDatabase(output.resourceGroup, output.account, output.name)),
      );
    }),
  });
