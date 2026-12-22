import type { GremlinGraphGetResults, IndexingPolicy } from "@azure/arm-cosmosdb";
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

export interface GremlinGraphProps {
  /** Resource group of the account. Changing it replaces the graph. */
  resourceGroup: string;
  /** Name of the Cosmos DB for Apache Gremlin account. Changing it replaces the graph. */
  account: string;
  /** Name of the database. Changing it replaces the graph. */
  database: string;
  /** Graph name. Generated when omitted. Changing it replaces the graph. */
  name?: string;
  /** Partition key path, e.g. `"/tenantId"`. Changing it replaces the graph (and its data). */
  partitionKey: string;
  /** Time to live for vertices and edges, in seconds; `-1` turns TTL on with no default. @default off */
  defaultTtl?: number;
  /** Unique key constraints: each entry is a set of paths. Changing it replaces the graph. */
  uniqueKeys?: string[][];
  /** Indexing policy. @default Azure's: consistent, every path indexed */
  indexingPolicy?: IndexingPolicy;
  /** The graph's own throughput. Omit on serverless accounts or to share the database's. */
  throughput?: Throughput;
}

export interface GremlinGraphAttributes {
  /** Graph name. */
  name: string;
  /** ARM ID of the graph. */
  graphId: string;
  /** Resource group of the account. */
  resourceGroup: string;
  /** Name of the account. */
  account: string;
  /** Name of the database. */
  database: string;
}

export interface GremlinGraph extends Resource<
  "Azure.CosmosDB.GremlinGraph",
  GremlinGraphProps,
  GremlinGraphAttributes,
  never,
  Providers
> {}

/**
 * A graph in an Azure Cosmos DB for Apache Gremlin database
 * (`.../gremlinDatabases/graphs`). Gremlin clients connect to the account's
 * `apiEndpoint` and address it as `/dbs/<database>/colls/<graph>`.
 *
 * ### Creating a Graph
 * **Example:** Graph partitioned by tenant
 * ```typescript
 * const people = yield* Azure.CosmosDB.GremlinGraph("people", {
 *   resourceGroup,
 *   account: graph.accountName,
 *   database: db.name,
 *   partitionKey: "/tenantId",
 * });
 * ```
 *
 * @resource
 */
export const GremlinGraph = Resource<GremlinGraph>("Azure.CosmosDB.GremlinGraph");

const graphName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 255 });

const getGraph = (resourceGroup: string, account: string, database: string, name: string) =>
  Effect.flatMap(cosmosClient, (client) =>
    orUndefinedIfNotFound(
      azure("gremlinResources.getGremlinGraph", () =>
        client.gremlinResources.getGremlinGraph(resourceGroup, account, database, name),
      ),
    ),
  );

const getThroughput = (resourceGroup: string, account: string, database: string, name: string) =>
  Effect.flatMap(cosmosClient, (client) =>
    azure("gremlinResources.getGremlinGraphThroughput", () =>
      client.gremlinResources.getGremlinGraphThroughput(resourceGroup, account, database, name),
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
  g: GremlinGraphGetResults,
): GremlinGraphAttributes => ({
  name,
  graphId: g.id!,
  resourceGroup,
  account,
  database,
});

export const GremlinGraphProvider = () =>
  Provider.succeed(GremlinGraph, {
    stables: ["name", "graphId", "resourceGroup", "account", "database"],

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
      if (olds !== undefined) {
        if (isResolved(n.partitionKey) && n.partitionKey !== olds.partitionKey) return replace;
        if (isResolved(n.uniqueKeys) && JSON.stringify(n.uniqueKeys ?? []) !== JSON.stringify(olds.uniqueKeys ?? []))
          return replace;
      }
      return undefined;
    }),

    // Untagged child resource: deleted with its database, nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const account = output?.account ?? olds.account;
      const database = output?.database ?? olds.database;
      const name = output?.name ?? (yield* graphName(id, olds.name));
      const observed = yield* getGraph(resourceGroup, account, database, name);
      return observed === undefined ? undefined : toAttrs(resourceGroup, account, database, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* cosmosClient;
      const { resourceGroup, account, database } = news;
      const name = news.name ?? output?.name ?? (yield* graphName(id, undefined));

      let observed = yield* getGraph(resourceGroup, account, database, name);
      const inSync =
        observed !== undefined &&
        (observed.resource?.defaultTtl ?? undefined) === news.defaultTtl &&
        (news.indexingPolicy === undefined ||
          JSON.stringify(indexingView(observed.resource?.indexingPolicy)) ===
            JSON.stringify(indexingView(news.indexingPolicy)));
      if (!inSync) {
        observed = yield* azure("gremlinResources.createUpdateGremlinGraph", () =>
          client.gremlinResources.createUpdateGremlinGraph(resourceGroup, account, database, name, {
            resource: {
              id: name,
              partitionKey: { paths: [news.partitionKey], kind: "Hash" },
              defaultTtl: news.defaultTtl,
              uniqueKeyPolicy: news.uniqueKeys ? { uniqueKeys: news.uniqueKeys.map((p) => ({ paths: p })) } : undefined,
              indexingPolicy: news.indexingPolicy,
            },
            options: observed === undefined ? throughputOptions(news.throughput) : undefined,
          }),
        );
      } else if (news.throughput !== undefined) {
        const current = yield* getThroughput(resourceGroup, account, database, name);
        if (!throughputMatches(current, news.throughput)) {
          yield* azure("gremlinResources.updateGremlinGraphThroughput", () =>
            client.gremlinResources.updateGremlinGraphThroughput(resourceGroup, account, database, name, {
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
        azure("gremlinResources.deleteGremlinGraph", () =>
          client.gremlinResources.deleteGremlinGraph(output.resourceGroup, output.account, output.database, output.name),
        ),
      );
    }),
  });
