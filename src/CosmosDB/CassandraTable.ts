import type { CassandraSchema, CassandraTableGetResults } from "@azure/arm-cosmosdb";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, isNotFound, orUndefinedIfNotFound, physicalName, sameName } from "../Arm.ts";
import { cosmosClient } from "../Clients.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { type Throughput, throughputMatches, throughputOptions, throughputResource } from "./Throughput.ts";

export interface CassandraTableProps {
  /** Resource group of the account. Changing it replaces the table. */
  resourceGroup: string;
  /** Name of the Cosmos DB for Apache Cassandra account. Changing it replaces the table. */
  account: string;
  /** Name of the keyspace. Changing it replaces the table. */
  keyspace: string;
  /** Table name (letters, digits and `_`). Generated when omitted. Changing it replaces the table. */
  name?: string;
  /**
   * Columns and their CQL types, e.g. `{ user_id: "uuid", name: "text" }`.
   * Columns can be added in place; Cassandra doesn't allow dropping or
   * retyping them through ARM.
   */
  columns: Record<string, string>;
  /** Partition key columns. Changing them replaces the table (and its data). */
  partitionKeys: string[];
  /** Clustering columns and their order. Changing them replaces the table (and its data). */
  clusterKeys?: Array<{ name: string; orderBy?: "Asc" | "Desc" }>;
  /** Time to live for rows, in seconds. @default off */
  defaultTtl?: number;
  /** The table's own throughput. Omit on serverless accounts or to share the keyspace's. */
  throughput?: Throughput;
}

export interface CassandraTableAttributes {
  /** Table name. */
  name: string;
  /** ARM ID of the table. */
  tableId: string;
  /** Resource group of the account. */
  resourceGroup: string;
  /** Name of the account. */
  account: string;
  /** Name of the keyspace. */
  keyspace: string;
}

export interface CassandraTable extends Resource<
  "Azure.CosmosDB.CassandraTable",
  CassandraTableProps,
  CassandraTableAttributes,
  never,
  Providers
> {}

/**
 * A table in an Azure Cosmos DB for Apache Cassandra keyspace
 * (`.../cassandraKeyspaces/tables`), with its schema.
 *
 * ### Creating a Table
 * **Example:** Events partitioned by device, newest first
 * ```typescript
 * const events = yield* Azure.CosmosDB.CassandraTable("events", {
 *   resourceGroup,
 *   account: cassandra.accountName,
 *   keyspace: ks.name,
 *   columns: { device_id: "uuid", ts: "timestamp", payload: "text" },
 *   partitionKeys: ["device_id"],
 *   clusterKeys: [{ name: "ts", orderBy: "Desc" }],
 * });
 * ```
 *
 * @resource
 */
export const CassandraTable = Resource<CassandraTable>("Azure.CosmosDB.CassandraTable");

const tableName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 48, lowercase: true, alphanumeric: true });

const getTable = (resourceGroup: string, account: string, keyspace: string, name: string) =>
  Effect.flatMap(cosmosClient, (client) =>
    orUndefinedIfNotFound(
      azure("cassandraResources.getCassandraTable", () =>
        client.cassandraResources.getCassandraTable(resourceGroup, account, keyspace, name),
      ),
    ),
  );

const getThroughput = (resourceGroup: string, account: string, keyspace: string, name: string) =>
  Effect.flatMap(cosmosClient, (client) =>
    azure("cassandraResources.getCassandraTableThroughput", () =>
      client.cassandraResources.getCassandraTableThroughput(resourceGroup, account, keyspace, name),
    ),
  ).pipe(
    Effect.map((t) => t.resource),
    Effect.catchIf(
      (e) => isNotFound(e) || e.statusCode === 400,
      () => Effect.succeed(undefined),
    ),
  );

const desiredSchema = (news: CassandraTableProps): CassandraSchema => ({
  columns: Object.entries(news.columns).map(([name, type]) => ({ name, type })),
  partitionKeys: news.partitionKeys.map((name) => ({ name })),
  clusterKeys: (news.clusterKeys ?? []).map((k) => ({ name: k.name, orderBy: k.orderBy ?? "Asc" })),
});

const columnsView = (schema: CassandraSchema | undefined) =>
  (schema?.columns ?? []).map((c) => `${String(c.name).toLowerCase()}:${String(c.type).toLowerCase().replace(/\s/g, "")}`).sort();

const keysView = (partitionKeys: string[], clusterKeys: CassandraTableProps["clusterKeys"]) =>
  JSON.stringify({
    partition: partitionKeys.map((k) => k.toLowerCase()),
    cluster: (clusterKeys ?? []).map((k) => `${k.name.toLowerCase()}:${(k.orderBy ?? "Asc").toLowerCase()}`),
  });

const toAttrs = (
  resourceGroup: string,
  account: string,
  keyspace: string,
  name: string,
  t: CassandraTableGetResults,
): CassandraTableAttributes => ({
  name,
  tableId: t.id!,
  resourceGroup,
  account,
  keyspace,
});

export const CassandraTableProvider = () =>
  Provider.succeed(CassandraTable, {
    stables: ["name", "tableId", "resourceGroup", "account", "keyspace"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      const replace = { action: "replace", deleteFirst: typeof n.name === "string" } as const;
      for (const [key, current] of [
        ["name", output.name],
        ["resourceGroup", output.resourceGroup],
        ["account", output.account],
        ["keyspace", output.keyspace],
      ] as const) {
        if (n[key] === undefined) continue;
        if (typeof n[key] !== "string" || !sameName(n[key] as string, current)) return replace;
      }
      if (olds !== undefined && isResolved(n.partitionKeys) && isResolved(n.clusterKeys)) {
        const next = keysView(n.partitionKeys as string[], n.clusterKeys as CassandraTableProps["clusterKeys"]);
        if (next !== keysView(olds.partitionKeys, olds.clusterKeys)) return replace;
      }
      return undefined;
    }),

    // Untagged child resource: deleted with its keyspace, nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const account = output?.account ?? olds.account;
      const keyspace = output?.keyspace ?? olds.keyspace;
      const name = output?.name ?? (yield* tableName(id, olds.name));
      const observed = yield* getTable(resourceGroup, account, keyspace, name);
      return observed === undefined ? undefined : toAttrs(resourceGroup, account, keyspace, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* cosmosClient;
      const { resourceGroup, account, keyspace } = news;
      const name = news.name ?? output?.name ?? (yield* tableName(id, undefined));
      const schema = desiredSchema(news);

      let observed = yield* getTable(resourceGroup, account, keyspace, name);
      const inSync =
        observed !== undefined &&
        // Azure reports TTL off as 0.
        (observed.resource?.defaultTtl ?? 0) === (news.defaultTtl ?? 0) &&
        JSON.stringify(columnsView(observed.resource?.schema)) === JSON.stringify(columnsView(schema));
      if (!inSync) {
        observed = yield* azure("cassandraResources.createUpdateCassandraTable", () =>
          client.cassandraResources.createUpdateCassandraTable(resourceGroup, account, keyspace, name, {
            resource: { id: name, schema, defaultTtl: news.defaultTtl },
            options: observed === undefined ? throughputOptions(news.throughput) : undefined,
          }),
        );
      } else if (news.throughput !== undefined) {
        const current = yield* getThroughput(resourceGroup, account, keyspace, name);
        if (!throughputMatches(current, news.throughput)) {
          yield* azure("cassandraResources.updateCassandraTableThroughput", () =>
            client.cassandraResources.updateCassandraTableThroughput(resourceGroup, account, keyspace, name, {
              resource: throughputResource(news.throughput!),
            }),
          );
        }
      }
      return toAttrs(resourceGroup, account, keyspace, name, observed!);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* cosmosClient;
      yield* ignoreNotFound(
        azure("cassandraResources.deleteCassandraTable", () =>
          client.cassandraResources.deleteCassandraTable(output.resourceGroup, output.account, output.keyspace, output.name),
        ),
      );
    }),
  });
