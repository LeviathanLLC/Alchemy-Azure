import type { IndexingPolicy, SqlContainerGetResults } from "@azure/arm-cosmosdb";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, isNotFound, orUndefinedIfNotFound, physicalName, sameName } from "../Arm.ts";
import { cosmosClient } from "../Clients.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { indexingView } from "./internal/Indexing.ts";
import { type Throughput, throughputMatches, throughputOptions, throughputResource } from "./Throughput.ts";

export interface SqlContainerProps {
  /** Resource group of the account. Changing it replaces the container. */
  resourceGroup: string;
  /** Name of the Cosmos DB account. Changing it replaces the container. */
  account: string;
  /** Name of the database. Changing it replaces the container. */
  database: string;
  /** Container name. Generated when omitted. Changing it replaces the container. */
  name?: string;
  /**
   * Partition key path(s), e.g. `"/tenantId"`, or up to three paths for a
   * hierarchical key. Changing it replaces the container (and its data).
   */
  partitionKey: string | string[];
  /**
   * Time to live for items, in seconds. `-1` turns TTL on with no default
   * expiry (items set their own `ttl`). @default off
   */
  defaultTtl?: number;
  /** Unique key constraints: each entry is a set of paths. Changing it replaces the container. */
  uniqueKeys?: string[][];
  /** Indexing policy. @default Azure's: consistent, every path indexed */
  indexingPolicy?: IndexingPolicy;
  /** The container's own throughput. Omit on serverless accounts or to share the database's. */
  throughput?: Throughput;
}

export interface SqlContainerAttributes {
  /** Container name: what the SDK's `database.container(name)` takes. */
  name: string;
  /** ARM ID of the container. */
  containerId: string;
  /** Resource group of the account. */
  resourceGroup: string;
  /** Name of the account. */
  account: string;
  /** Name of the database. */
  database: string;
  /** Partition key paths. */
  partitionKeyPaths: string[];
}

export interface SqlContainer extends Resource<
  "Azure.CosmosDB.SqlContainer",
  SqlContainerProps,
  SqlContainerAttributes,
  never,
  Providers
> {}

/**
 * A Cosmos DB for NoSQL container (`.../sqlDatabases/containers`).
 *
 * ### Creating a Container
 * **Example:** Orders partitioned by customer, expiring after 30 days
 * ```typescript
 * const orders = yield* Azure.CosmosDB.SqlContainer("orders", {
 *   resourceGroup,
 *   account: cosmos.accountName,
 *   database: db.name,
 *   partitionKey: "/customerId",
 *   defaultTtl: 60 * 60 * 24 * 30,
 * });
 * ```
 *
 * @resource
 */
export const SqlContainer = Resource<SqlContainer>("Azure.CosmosDB.SqlContainer");

const containerName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 255 });

const paths = (key: string | string[]) => (Array.isArray(key) ? key : [key]);

const getContainer = (resourceGroup: string, account: string, database: string, name: string) =>
  Effect.flatMap(cosmosClient, (client) =>
    orUndefinedIfNotFound(
      azure("sqlResources.getSqlContainer", () =>
        client.sqlResources.getSqlContainer(resourceGroup, account, database, name),
      ),
    ),
  );

const getThroughput = (resourceGroup: string, account: string, database: string, name: string) =>
  Effect.flatMap(cosmosClient, (client) =>
    azure("sqlResources.getSqlContainerThroughput", () =>
      client.sqlResources.getSqlContainerThroughput(resourceGroup, account, database, name),
    ),
  ).pipe(
    Effect.map((t) => t.resource),
    Effect.catchIf(
      (e) => isNotFound(e) || e.statusCode === 400,
      () => Effect.succeed(undefined),
    ),
  );


const toAttrs = (
  resourceGroup: string,
  account: string,
  database: string,
  name: string,
  c: SqlContainerGetResults,
): SqlContainerAttributes => ({
  name,
  containerId: c.id!,
  resourceGroup,
  account,
  database,
  partitionKeyPaths: c.resource?.partitionKey?.paths ?? [],
});

export const SqlContainerProvider = () =>
  Provider.succeed(SqlContainer, {
    stables: ["name", "containerId", "resourceGroup", "account", "database", "partitionKeyPaths"],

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
      if (isResolved(n.partitionKey) && JSON.stringify(paths(n.partitionKey as string | string[])) !== JSON.stringify(output.partitionKeyPaths))
        return replace;
      if (olds !== undefined && isResolved(n.uniqueKeys) && JSON.stringify(n.uniqueKeys ?? []) !== JSON.stringify(olds.uniqueKeys ?? []))
        return replace;
      return undefined;
    }),

    // Untagged child resource: deleted with its database, nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const account = output?.account ?? olds.account;
      const database = output?.database ?? olds.database;
      const name = output?.name ?? (yield* containerName(id, olds.name));
      const observed = yield* getContainer(resourceGroup, account, database, name);
      return observed === undefined ? undefined : toAttrs(resourceGroup, account, database, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* cosmosClient;
      const { resourceGroup, account, database } = news;
      const name = news.name ?? output?.name ?? (yield* containerName(id, undefined));
      const keyPaths = paths(news.partitionKey);
      const resource = {
        id: name,
        partitionKey: { paths: keyPaths, kind: keyPaths.length > 1 ? "MultiHash" : "Hash", version: 2 },
        defaultTtl: news.defaultTtl,
        uniqueKeyPolicy: news.uniqueKeys ? { uniqueKeys: news.uniqueKeys.map((p) => ({ paths: p })) } : undefined,
        indexingPolicy: news.indexingPolicy,
      } as const;

      let observed = yield* getContainer(resourceGroup, account, database, name);
      const inSync =
        observed !== undefined &&
        (observed.resource?.defaultTtl ?? undefined) === news.defaultTtl &&
        (news.indexingPolicy === undefined ||
          JSON.stringify(indexingView(observed.resource?.indexingPolicy)) ===
            JSON.stringify(indexingView(news.indexingPolicy)));
      if (!inSync) {
        // PUT is an upsert: creates, or updates TTL and indexing in place.
        observed = yield* azure("sqlResources.createUpdateSqlContainer", () =>
          client.sqlResources.createUpdateSqlContainer(resourceGroup, account, database, name, {
            resource,
            options: observed === undefined ? throughputOptions(news.throughput) : undefined,
          }),
        );
      } else if (news.throughput !== undefined) {
        const current = yield* getThroughput(resourceGroup, account, database, name);
        if (!throughputMatches(current, news.throughput)) {
          yield* azure("sqlResources.updateSqlContainerThroughput", () =>
            client.sqlResources.updateSqlContainerThroughput(resourceGroup, account, database, name, {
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
        azure("sqlResources.deleteSqlContainer", () =>
          client.sqlResources.deleteSqlContainer(output.resourceGroup, output.account, output.database, output.name),
        ),
      );
    }),
  });
