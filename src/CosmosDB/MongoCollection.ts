import type { MongoDBCollectionGetResults, MongoIndex } from "@azure/arm-cosmosdb";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, isNotFound, orUndefinedIfNotFound, physicalName, sameName } from "../Arm.ts";
import { cosmosClient } from "../Clients.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { type Throughput, throughputMatches, throughputOptions, throughputResource } from "./Throughput.ts";

export interface MongoCollectionIndex {
  /** Indexed fields, e.g. `["customerId"]` or `["customerId", "createdAt"]` for a compound index. */
  keys: string[];
  /** Reject documents that duplicate the key. On a sharded collection the keys must include the shard key. */
  unique?: boolean;
  /**
   * Expire documents this many seconds after they were last written: a TTL
   * index, which must be on `["_ts"]` alone.
   */
  expireAfterSeconds?: number;
}

export interface MongoCollectionProps {
  /** Resource group of the account. Changing it replaces the collection. */
  resourceGroup: string;
  /** Name of the Cosmos DB for MongoDB account. Changing it replaces the collection. */
  account: string;
  /** Name of the database. Changing it replaces the collection. */
  database: string;
  /**
   * Collection name; `<database>.<collection>` may not exceed 120 bytes. Generated (up to 70
   * characters) when omitted. Changing it replaces the collection.
   */
  name?: string;
  /**
   * Shard key field (hashed), e.g. `"customerId"`. Unsharded when omitted.
   * Changing it replaces the collection (and its data).
   */
  shardKey?: string;
  /**
   * Indexes besides the `_id` index Azure always keeps. When given, the
   * collection's indexes are exactly these.
   */
  indexes?: MongoCollectionIndex[];
  /** The collection's own throughput. Omit on serverless accounts or to share the database's. */
  throughput?: Throughput;
}

export interface MongoCollectionAttributes {
  /** Collection name. */
  name: string;
  /** ARM ID of the collection. */
  collectionId: string;
  /** Resource group of the account. */
  resourceGroup: string;
  /** Name of the account. */
  account: string;
  /** Name of the database. */
  database: string;
}

export interface MongoCollection extends Resource<
  "Azure.CosmosDB.MongoCollection",
  MongoCollectionProps,
  MongoCollectionAttributes,
  never,
  Providers
> {}

/**
 * A collection in an Azure Cosmos DB for MongoDB (RU) database
 * (`.../mongodbDatabases/collections`), with its shard key and indexes.
 *
 * ### Creating a Collection
 * **Example:** Sharded collection with a unique index and a 30-day TTL
 * ```typescript
 * const orders = yield* Azure.CosmosDB.MongoCollection("orders", {
 *   resourceGroup,
 *   account: mongo.accountName,
 *   database: db.name,
 *   shardKey: "customerId",
 *   indexes: [
 *     { keys: ["customerId", "orderNumber"], unique: true },
 *     { keys: ["_ts"], expireAfterSeconds: 2592000 },
 *   ],
 * });
 * ```
 *
 * @resource
 */
export const MongoCollection = Resource<MongoCollection>("Azure.CosmosDB.MongoCollection");

const collectionName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 70 });

const getCollection = (resourceGroup: string, account: string, database: string, name: string) =>
  Effect.flatMap(cosmosClient, (client) =>
    orUndefinedIfNotFound(
      azure("mongoDBResources.getMongoDBCollection", () =>
        client.mongoDBResources.getMongoDBCollection(resourceGroup, account, database, name),
      ),
    ),
  );

const getThroughput = (resourceGroup: string, account: string, database: string, name: string) =>
  Effect.flatMap(cosmosClient, (client) =>
    azure("mongoDBResources.getMongoDBCollectionThroughput", () =>
      client.mongoDBResources.getMongoDBCollectionThroughput(resourceGroup, account, database, name),
    ),
  ).pipe(
    Effect.map((t) => t.resource),
    Effect.catchIf(
      (e) => isNotFound(e) || e.statusCode === 400,
      () => Effect.succeed(undefined),
    ),
  );

const isIdIndex = (keys: readonly string[] | undefined) => keys?.length === 1 && keys[0] === "_id";

const toSdkIndexes = (indexes: MongoCollectionIndex[]): MongoIndex[] => [
  { key: { keys: ["_id"] } },
  ...indexes
    .filter((i) => !isIdIndex(i.keys))
    .map((i) => ({
      key: { keys: i.keys },
      ...(i.unique !== undefined || i.expireAfterSeconds !== undefined
        ? {
            options: {
              ...(i.unique !== undefined ? { unique: i.unique } : {}),
              ...(i.expireAfterSeconds !== undefined ? { expireAfterSeconds: i.expireAfterSeconds } : {}),
            },
          }
        : {}),
    })),
];

/** Indexes as comparable strings, minus the `_id` index (and the shard key's, which Azure adds). */
const indexView = (indexes: readonly MongoIndex[] | undefined, shardKey: string | undefined) =>
  (indexes ?? [])
    .filter((i) => !isIdIndex(i.key?.keys))
    .filter((i) => !(shardKey !== undefined && i.key?.keys?.length === 1 && i.key.keys[0] === shardKey && !i.options?.unique))
    .map((i) => `${(i.key?.keys ?? []).join(",")}|${i.options?.unique ?? false}|${i.options?.expireAfterSeconds ?? ""}`)
    .sort();

const toAttrs = (
  resourceGroup: string,
  account: string,
  database: string,
  name: string,
  c: MongoDBCollectionGetResults,
): MongoCollectionAttributes => ({
  name,
  collectionId: c.id!,
  resourceGroup,
  account,
  database,
});

export const MongoCollectionProvider = () =>
  Provider.succeed(MongoCollection, {
    stables: ["name", "collectionId", "resourceGroup", "account", "database"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      const replace = { action: "replace", deleteFirst: typeof n.name === "string" } as const;
      for (const [key, current] of [
        ["name", output.name],
        ["resourceGroup", output.resourceGroup],
        ["account", output.account],
        ["database", output.database],
      ] as const) {
        if (n[key] === undefined) continue;
        if (typeof n[key] !== "string" || !sameName(n[key] as string, current)) return replace;
      }
      if (olds !== undefined && isResolved(n.shardKey) && (n.shardKey ?? undefined) !== (olds.shardKey ?? undefined))
        return replace;
      return undefined;
    }),

    // Untagged child resource: deleted with its database, nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const account = output?.account ?? olds.account;
      const database = output?.database ?? olds.database;
      const name = output?.name ?? (yield* collectionName(id, olds.name));
      const observed = yield* getCollection(resourceGroup, account, database, name);
      return observed === undefined ? undefined : toAttrs(resourceGroup, account, database, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* cosmosClient;
      const { resourceGroup, account, database } = news;
      const name = news.name ?? output?.name ?? (yield* collectionName(id, undefined));

      let observed = yield* getCollection(resourceGroup, account, database, name);
      const inSync =
        observed !== undefined &&
        (news.indexes === undefined ||
          JSON.stringify(indexView(observed.resource?.indexes, news.shardKey)) ===
            JSON.stringify(indexView(toSdkIndexes(news.indexes), news.shardKey)));
      if (!inSync) {
        // PUT is an upsert: creates, or replaces the index set in place.
        observed = yield* azure("mongoDBResources.createUpdateMongoDBCollection", () =>
          client.mongoDBResources.createUpdateMongoDBCollection(resourceGroup, account, database, name, {
            resource: {
              id: name,
              ...(news.shardKey ? { shardKey: { [news.shardKey]: "Hash" } } : {}),
              ...(news.indexes ? { indexes: toSdkIndexes(news.indexes) } : {}),
            },
            options: observed === undefined ? throughputOptions(news.throughput) : undefined,
          }),
        );
      } else if (news.throughput !== undefined) {
        const current = yield* getThroughput(resourceGroup, account, database, name);
        if (!throughputMatches(current, news.throughput)) {
          yield* azure("mongoDBResources.updateMongoDBCollectionThroughput", () =>
            client.mongoDBResources.updateMongoDBCollectionThroughput(resourceGroup, account, database, name, {
              resource: throughputResource(news.throughput!),
            }),
          );
        }
      }
      return toAttrs(resourceGroup, account, database, name, observed!);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* cosmosClient;
      yield* ignoreNotFound(
        azure("mongoDBResources.deleteMongoDBCollection", () =>
          client.mongoDBResources.deleteMongoDBCollection(output.resourceGroup, output.account, output.database, output.name),
        ),
      );
    }),
  });
