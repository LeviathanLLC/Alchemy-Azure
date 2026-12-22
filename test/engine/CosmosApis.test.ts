/**
 * Cosmos DB MongoDB, Table, Gremlin and Cassandra accounts and their
 * databases, collections, tables, graphs and keyspaces, through the real
 * Alchemy engine against the in-memory fake ARM.
 */
import * as Test from "@alchemy.run/test/Bun";
import { afterAll, expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Azure from "../../src/index.ts";
import { startFakeArm } from "../support/FakeArm.ts";

const arm = startFakeArm({
  enrich: (path, body) => {
    // Azure adds the `_id` index to every MongoDB collection, and an index on the shard key.
    if (/\/mongodbdatabases\/[^/]+\/collections\/[^/]+$/i.test(path)) {
      const resource = body.properties?.resource;
      if (resource) {
        const indexes: any[] = resource.indexes ?? [{ key: { keys: ["_id"] } }];
        const shard = Object.keys(resource.shardKey ?? {})[0];
        if (shard && !indexes.some((i) => i.key?.keys?.length === 1 && i.key.keys[0] === shard)) {
          indexes.push({ key: { keys: [shard] } });
        }
        resource.indexes = indexes;
      }
    }
  },
});
afterAll(() => arm.stop());

const { test } = Test.make({
  providers: Azure.providers().pipe(
    Layer.provide(
      Azure.fromCredential(arm.credential, {
        subscriptionId: arm.subscriptionId,
        resourceManagerEndpoint: arm.url,
        location: "eastus",
      }),
    ),
  ),
});

const program = (o: { mongoVersion: "6.0" | "7.0"; ttlDays: number; graphTtl: number; extraColumn: boolean }) =>
  Effect.gen(function* () {
    const group = yield* Azure.Resources.ResourceGroup("rg");
    const resourceGroup = group.resourceGroupName;

    const mongo = yield* Azure.CosmosDB.DatabaseAccount("mongo", {
      resourceGroup,
      api: "MongoDB",
      mongoServerVersion: o.mongoVersion,
    });
    const mdb = yield* Azure.CosmosDB.MongoDatabase("shop", { resourceGroup, account: mongo.accountName });
    const orders = yield* Azure.CosmosDB.MongoCollection("orders", {
      resourceGroup,
      account: mongo.accountName,
      database: mdb.name,
      shardKey: "customerId",
      indexes: [
        { keys: ["customerId", "orderNumber"], unique: true },
        { keys: ["_ts"], expireAfterSeconds: o.ttlDays * 86400 },
      ],
    });

    const tables = yield* Azure.CosmosDB.DatabaseAccount("tables", { resourceGroup, api: "Table" });
    const sessions = yield* Azure.CosmosDB.Table("sessions", { resourceGroup, account: tables.accountName });

    const graph = yield* Azure.CosmosDB.DatabaseAccount("graph", { resourceGroup, api: "Gremlin" });
    const gdb = yield* Azure.CosmosDB.GremlinDatabase("social", { resourceGroup, account: graph.accountName });
    const people = yield* Azure.CosmosDB.GremlinGraph("people", {
      resourceGroup,
      account: graph.accountName,
      database: gdb.name,
      partitionKey: "/tenantId",
      defaultTtl: o.graphTtl,
    });

    const cassandra = yield* Azure.CosmosDB.DatabaseAccount("wide", { resourceGroup, api: "Cassandra" });
    const ks = yield* Azure.CosmosDB.CassandraKeyspace("telemetry", { resourceGroup, account: cassandra.accountName });
    const events = yield* Azure.CosmosDB.CassandraTable("events", {
      resourceGroup,
      account: cassandra.accountName,
      keyspace: ks.name,
      columns: { device_id: "uuid", ts: "timestamp", payload: "text", ...(o.extraColumn ? { source: "text" } : {}) },
      partitionKeys: ["device_id"],
      clusterKeys: [{ name: "ts", orderBy: "Desc" }],
    });

    return {
      apis: [mongo.api, tables.api, graph.api, cassandra.api],
      endpoints: [mongo.apiEndpoint, tables.apiEndpoint, graph.apiEndpoint, cassandra.apiEndpoint],
      collection: orders.collectionId,
      table: sessions.tableId,
      graph: people.graphId,
      events: events.tableId,
      tableName: sessions.name,
      eventsName: events.name,
    };
  });

test.provider(
  "cosmos db mongo, table, gremlin and cassandra apis",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const v1 = { mongoVersion: "6.0" as const, ttlDays: 30, graphTtl: -1, extraColumn: false };
      const out = yield* stack.deploy(program(v1));
      expect(out.apis).toEqual(["MongoDB", "Table", "Gremlin", "Cassandra"]);
      expect(out.endpoints[0]).toMatch(/\.mongo\.cosmos\.azure\.com$/);
      expect(out.endpoints[1]).toMatch(/^https:\/\/[^.]+\.table\.cosmos\.azure\.com:443\/$/);
      expect(out.endpoints[2]).toMatch(/^wss:\/\/[^.]+\.gremlin\.cosmos\.azure\.com:443\/$/);
      expect(out.endpoints[3]).toMatch(/\.cassandra\.cosmos\.azure\.com$/);
      expect(out.tableName).toMatch(/^[a-zA-Z][a-zA-Z0-9]+$/);
      expect(out.eventsName).toMatch(/^[a-z][a-z0-9]+$/);

      const find = (fragment: RegExp) => [...arm.resources.entries()].filter(([k]) => fragment.test(k)).map(([, v]) => v);
      const accounts = find(/\/databaseaccounts\/[^/]+$/);
      const mongo = accounts.find((a) => a.kind === "MongoDB");
      expect(mongo.properties.apiProperties.serverVersion).toBe("6.0");
      const caps = accounts.flatMap((a) => (a.properties.capabilities ?? []).map((c: any) => c.name)).sort();
      expect(caps).toEqual(["EnableCassandra", "EnableGremlin", "EnableTable"]);
      expect(accounts.every((a) => a.properties.capacityMode === "Serverless")).toBe(true);
      const events = find(/\/cassandrakeyspaces\/[^/]+\/tables\/[^/]+$/)[0];
      expect(events.properties.resource.schema.clusterKeys).toEqual([{ name: "ts", orderBy: "Desc" }]);

      let mark = arm.writes.length;
      yield* stack.deploy(program(v1), { force: true });
      expect(arm.writes.slice(mark)).toEqual([]);

      // Server upgrade, new TTL index value, graph TTL and an added column: all in place.
      mark = arm.writes.length;
      const updated = yield* stack.deploy(program({ mongoVersion: "7.0", ttlDays: 7, graphTtl: 3600, extraColumn: true }));
      const writes = arm.writes.slice(mark);
      expect(writes.filter((w) => w.startsWith("DELETE"))).toEqual([]);
      expect(updated.collection).toBe(out.collection);
      expect(updated.graph).toBe(out.graph);
      expect(updated.events).toBe(out.events);
      expect(find(/\/databaseaccounts\/[^/]+$/).find((a) => a.kind === "MongoDB").properties.apiProperties.serverVersion).toBe("7.0");
      const ttl = find(/\/collections\/[^/]+$/)[0].properties.resource.indexes.find((i: any) => i.key.keys[0] === "_ts");
      expect(ttl.options.expireAfterSeconds).toBe(7 * 86400);
      expect(find(/\/graphs\/[^/]+$/)[0].properties.resource.defaultTtl).toBe(3600);
      expect(find(/\/cassandrakeyspaces\/[^/]+\/tables\/[^/]+$/)[0].properties.resource.schema.columns).toHaveLength(4);

      mark = arm.writes.length;
      yield* stack.deploy(program({ mongoVersion: "7.0", ttlDays: 7, graphTtl: 3600, extraColumn: true }), { force: true });
      expect(arm.writes.slice(mark)).toEqual([]);

      yield* stack.destroy();
      expect([...arm.resources.keys()]).toEqual([]);
    }),
  { timeout: 120_000 },
);
