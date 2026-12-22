import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, isNotFound, orUndefinedIfNotFound, physicalName, sameName } from "../Arm.ts";
import { cosmosClient } from "../Clients.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { type Throughput, throughputMatches, throughputOptions, throughputResource } from "./Throughput.ts";

export interface CassandraKeyspaceProps {
  /** Resource group of the account. Changing it replaces the keyspace. */
  resourceGroup: string;
  /** Name of the Cosmos DB Cassandra account. Changing it replaces the keyspace. */
  account: string;
  /** Keyspace name (letters, digits and `_`, up to 48 characters). Generated when omitted. Changing it replaces the keyspace. */
  name?: string;
  /**
   * Throughput shared by the keyspace's tables. Omit on serverless accounts.
   */
  throughput?: Throughput;
}

export interface CassandraKeyspaceAttributes {
  /** Keyspace name. */
  name: string;
  /** ARM ID of the keyspace. */
  keyspaceId: string;
  /** Resource group of the account. */
  resourceGroup: string;
  /** Name of the account. */
  account: string;
}

export interface CassandraKeyspace extends Resource<
  "Azure.CosmosDB.CassandraKeyspace",
  CassandraKeyspaceProps,
  CassandraKeyspaceAttributes,
  never,
  Providers
> {}

/**
 * A keyspace of an Azure Cosmos DB for Apache Cassandra account (`.../databaseAccounts/cassandraKeyspaces`).
 *
 * ### Creating a Keyspace
 * **Example:** A keyspace in a Cassandra account
 * ```typescript
 * const ks = yield* Azure.CosmosDB.CassandraKeyspace("app", { resourceGroup, account: cassandra.accountName });
 * ```
 *
 * @resource
 */
export const CassandraKeyspace = Resource<CassandraKeyspace>("Azure.CosmosDB.CassandraKeyspace");

const resourceName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 48, lowercase: true, alphanumeric: true });

const getCassandraKeyspace = (resourceGroup: string, account: string, name: string) =>
  Effect.flatMap(cosmosClient, (client) =>
    orUndefinedIfNotFound(azure("cassandraResources.getCassandraKeyspace", () => client.cassandraResources.getCassandraKeyspace(resourceGroup, account, name))),
  );

/** Current throughput, or undefined when it has none of its own (serverless, or shared). */
const getThroughput = (resourceGroup: string, account: string, name: string) =>
  Effect.flatMap(cosmosClient, (client) =>
    azure("cassandraResources.getCassandraKeyspaceThroughput", () => client.cassandraResources.getCassandraKeyspaceThroughput(resourceGroup, account, name)),
  ).pipe(
    Effect.map((t) => t.resource),
    Effect.catchIf(
      (e) => isNotFound(e) || e.statusCode === 400,
      () => Effect.succeed(undefined),
    ),
  );

const toAttrs = (resourceGroup: string, account: string, name: string, id: string): CassandraKeyspaceAttributes => ({
  name,
  keyspaceId: id,
  resourceGroup,
  account,
});

export const CassandraKeyspaceProvider = () =>
  Provider.succeed(CassandraKeyspace, {
    stables: ["name", "keyspaceId", "resourceGroup", "account"],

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
      const observed = yield* getCassandraKeyspace(resourceGroup, account, name);
      return observed === undefined ? undefined : toAttrs(resourceGroup, account, name, observed.id!);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* cosmosClient;
      const { resourceGroup, account } = news;
      const name = news.name ?? output?.name ?? (yield* resourceName(id, undefined));

      let observed = yield* getCassandraKeyspace(resourceGroup, account, name);
      if (observed === undefined) {
        observed = yield* azure("cassandraResources.createUpdateCassandraKeyspace", () =>
          client.cassandraResources.createUpdateCassandraKeyspace(resourceGroup, account, name, {
            resource: { id: name },
            options: throughputOptions(news.throughput),
          }),
        );
      } else if (news.throughput !== undefined) {
        const current = yield* getThroughput(resourceGroup, account, name);
        if (!throughputMatches(current, news.throughput)) {
          yield* azure("cassandraResources.updateCassandraKeyspaceThroughput", () =>
            client.cassandraResources.updateCassandraKeyspaceThroughput(resourceGroup, account, name, {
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
        azure("cassandraResources.deleteCassandraKeyspace", () => client.cassandraResources.deleteCassandraKeyspace(output.resourceGroup, output.account, output.name)),
      );
    }),
  });
