/**
 * Azure Managed Redis (cluster + default database, Entra access policy
 * assignment) and classic Azure Cache for Redis (with a firewall rule),
 * through the real Alchemy engine against the in-memory fake ARM.
 */
import * as Test from "@alchemy.run/test/Bun";
import { afterAll, expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Azure from "../../src/index.ts";
import { startFakeArm } from "../support/FakeArm.ts";

const arm = startFakeArm({
  enrich: (path, body) => {
    const lower = path.toLowerCase();
    const name = path.split("/").at(-1)!;
    const props = body.properties;
    if (/microsoft\.cache\/redisenterprise\/[^/]+$/.test(lower)) {
      props.hostName = `${name}.eastus.redis.azure.net`;
    } else if (/microsoft\.cache\/redisenterprise\/[^/]+\/databases\/default$/.test(lower)) {
      props.port ??= 10000;
    } else if (/microsoft\.cache\/redis\/[^/]+$/.test(lower)) {
      props.hostName = `${name}.redis.cache.windows.net`;
      props.sslPort = 6380;
      props.port = 6379;
      // Azure reports the full version.
      if (props.redisVersion && !props.redisVersion.includes(".")) props.redisVersion = `${props.redisVersion}.0.14`;
    }
  },
  handle: ({ method, path }, resources) => {
    if (method !== "POST" || !/\/listkeys$/i.test(path)) return undefined;
    if (!resources.has(path.toLowerCase().replace(/\/listkeys$/, ""))) return undefined;
    return Response.json({ primaryKey: "primary-key", secondaryKey: "secondary-key" });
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

const program = (o: { sku: string; keys: boolean; rdb?: "1h" | "6h"; capacity: number; startIp: string }) =>
  Effect.gen(function* () {
    const group = yield* Azure.Resources.ResourceGroup("rg");
    const resourceGroup = group.resourceGroupName;
    const identity = yield* Azure.ManagedIdentity.UserAssignedIdentity("app", { resourceGroup });

    const managed = yield* Azure.Cache.ManagedRedis("managed", {
      resourceGroup,
      sku: o.sku,
      highAvailability: "Disabled",
      accessKeysAuthentication: o.keys,
      persistence: o.rdb ? { rdb: o.rdb } : undefined,
      modules: [{ name: "RedisJSON" }],
    });
    const access = yield* Azure.Cache.AccessPolicyAssignment("app-access", {
      resourceGroup,
      managedRedis: managed.managedRedisName,
      principalId: identity.principalId,
    });

    const classic = yield* Azure.Cache.Redis("classic", { resourceGroup, capacity: o.capacity, maxmemoryPolicy: "allkeys-lru" });
    yield* Azure.Cache.FirewallRule("office", {
      resourceGroup,
      redis: classic.redisName,
      startIp: o.startIp,
      endIp: "203.0.113.255",
    });

    return {
      managedEndpoint: managed.endpoint,
      managedKey: managed.primaryKey,
      accessPrincipal: access.principalId,
      principalId: identity.principalId,
      classicEndpoint: classic.endpoint,
      classicKey: classic.primaryKey,
    };
  });

test.provider(
  "managed redis and classic redis",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const v1 = { sku: "Balanced_B0", keys: false, capacity: 0, startIp: "203.0.113.0" };
      const out = yield* stack.deploy(program(v1));
      expect(out.managedEndpoint).toMatch(/\.redis\.azure\.net:10000$/);
      expect(Redacted.value(out.managedKey)).toBe("");
      expect(out.accessPrincipal).toBe(out.principalId);
      expect(out.classicEndpoint).toMatch(/\.redis\.cache\.windows\.net:6380$/);
      expect(Redacted.value(out.classicKey)).toBe("primary-key");

      const find = (re: RegExp) => [...arm.resources.entries()].find(([k]) => re.test(k))?.[1];
      const database = find(/redisenterprise\/[^/]+\/databases\/default$/);
      expect(database.properties.modules).toEqual([{ name: "RedisJSON" }]);
      expect(database.properties.clusteringPolicy).toBe("OSSCluster");

      let mark = arm.writes.length;
      yield* stack.deploy(program(v1), { force: true });
      expect(arm.writes.slice(mark)).toEqual([]);

      // Scale up, keys on, persistence, a bigger classic cache and a new rule range: all in place.
      mark = arm.writes.length;
      const v2 = { sku: "Balanced_B1", keys: true, rdb: "6h" as const, capacity: 1, startIp: "203.0.113.10" };
      const updated = yield* stack.deploy(program(v2));
      expect(arm.writes.slice(mark).filter((w) => w.startsWith("DELETE"))).toEqual([]);
      expect(Redacted.value(updated.managedKey)).toBe("primary-key");
      expect(find(/redisenterprise\/[^/]+$/).sku.name).toBe("Balanced_B1");
      expect(find(/redisenterprise\/[^/]+\/databases\/default$/).properties.persistence).toMatchObject({ rdbEnabled: true, rdbFrequency: "6h" });
      expect(find(/microsoft\.cache\/redis\/[^/]+$/).properties.sku.capacity).toBe(1);

      mark = arm.writes.length;
      yield* stack.deploy(program(v2), { force: true });
      expect(arm.writes.slice(mark)).toEqual([]);

      yield* stack.destroy();
      expect([...arm.resources.keys()]).toEqual([]);
    }),
  { timeout: 120_000 },
);
