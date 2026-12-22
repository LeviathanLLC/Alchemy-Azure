/**
 * Live: one serverless Cosmos DB account per non-SQL API (MongoDB, Table,
 * Gremlin, Cassandra), each with a database/collection, table, graph or
 * keyspace/table. Serverless bills per request, so an idle stack costs
 * nothing beyond storage; account creation takes several minutes.
 *
 *   AZURE_TOKEN_CREDENTIALS=AzureCliCredential ALCHEMY_AZURE_LIVE=1 \
 *   AZURE_SUBSCRIPTION_ID=... AZURE_LOCATION=eastus2 \
 *   bun test test/live/CosmosApis.test.ts --timeout 5400000
 *
 * AZURE_COSMOS_LOCATION puts the accounts in another region when the
 * group's region is out of Cosmos DB capacity.
 */
import { expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Azure from "../../src/index.ts";
import { enabled, lifecycle, test } from "../support/Live.ts";

const cosmosLocation = process.env.AZURE_COSMOS_LOCATION;

test.provider.skipIf(!enabled)("cosmosapis: mongo, table, gremlin and cassandra", (stack) =>
  lifecycle(
    stack,
    Effect.gen(function* () {
      const group = yield* Azure.Resources.ResourceGroup("rg");
      const resourceGroup = group.resourceGroupName;
      const at = cosmosLocation ? { location: cosmosLocation } : {};

      const mongo = yield* Azure.CosmosDB.DatabaseAccount("mongo", { resourceGroup, ...at, api: "MongoDB" });
      const mdb = yield* Azure.CosmosDB.MongoDatabase("shop", { resourceGroup, account: mongo.accountName });
      const orders = yield* Azure.CosmosDB.MongoCollection("orders", {
        resourceGroup,
        account: mongo.accountName,
        database: mdb.name,
        shardKey: "customerId",
        indexes: [
          { keys: ["customerId", "orderNumber"], unique: true },
          { keys: ["customerId", "createdAt"] },
          { keys: ["_ts"], expireAfterSeconds: 2592000 },
        ],
      });

      const tables = yield* Azure.CosmosDB.DatabaseAccount("tables", { resourceGroup, ...at, api: "Table" });
      const sessions = yield* Azure.CosmosDB.Table("sessions", { resourceGroup, account: tables.accountName });

      const graph = yield* Azure.CosmosDB.DatabaseAccount("graph", { resourceGroup, ...at, api: "Gremlin" });
      const gdb = yield* Azure.CosmosDB.GremlinDatabase("social", { resourceGroup, account: graph.accountName });
      const people = yield* Azure.CosmosDB.GremlinGraph("people", {
        resourceGroup,
        account: graph.accountName,
        database: gdb.name,
        partitionKey: "/tenantId",
        defaultTtl: -1,
      });

      const wide = yield* Azure.CosmosDB.DatabaseAccount("wide", { resourceGroup, ...at, api: "Cassandra" });
      const ks = yield* Azure.CosmosDB.CassandraKeyspace("telemetry", { resourceGroup, account: wide.accountName });
      const events = yield* Azure.CosmosDB.CassandraTable("events", {
        resourceGroup,
        account: wide.accountName,
        keyspace: ks.name,
        columns: { device_id: "uuid", ts: "timestamp", payload: "text" },
        partitionKeys: ["device_id"],
        clusterKeys: [{ name: "ts", orderBy: "Desc" }],
      });

      return {
        resourceGroup,
        apis: [mongo.api, tables.api, graph.api, wide.api],
        endpoints: [mongo.apiEndpoint, tables.apiEndpoint, graph.apiEndpoint, wide.apiEndpoint],
        ids: [orders.collectionId, sessions.tableId, people.graphId, events.tableId],
      };
    }),
    (out) => {
      expect(out.apis).toEqual(["MongoDB", "Table", "Gremlin", "Cassandra"]);
      expect(out.endpoints[1]).toMatch(/^https:\/\/[^.]+\.table\.cosmos\.azure\.com:443\/$/);
      expect(out.endpoints[2]).toMatch(/^wss:\/\/[^.]+\.gremlin\.cosmos\.azure\.com:443\/$/);
      for (const id of out.ids) expect(id).toMatch(/^\/subscriptions\//);
    },
  ),
);
