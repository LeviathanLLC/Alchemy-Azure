/**
 * Azure SQL lifecycle through the real Alchemy engine and the official
 * `@azure/arm-sql` client, against the in-memory fake ARM.
 */
import * as Test from "@alchemy.run/test/Bun";
import { afterAll, expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Azure from "../../src/index.ts";
import { startFakeArm } from "../support/FakeArm.ts";

const ONLY = /^(\/subscriptions\/.+\/providers\/microsoft\.sql\/servers\/[^/]+)\/azureadonlyauthentications\/default$/i;

const arm = startFakeArm({
  enrich: (path, body) => {
    if (/microsoft\.sql\/servers\/[^/]+$/i.test(path)) {
      body.properties.fullyQualifiedDomainName = `${body.name}.database.windows.net`;
    }
  },
  // Azure mirrors the Entra-only flag into the server's expanded admin.
  handle: ({ method, path, body }, resources) => {
    const match = method === "PUT" ? path.match(ONLY) : null;
    const server = match ? resources.get(match[1]!.toLowerCase()) : undefined;
    if (server) {
      server.properties.administrators = {
        ...server.properties.administrators,
        azureADOnlyAuthentication: body.properties.azureADOnlyAuthentication,
      };
    }
    return undefined;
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

const ADMIN_GROUP = "11111111-1111-4111-8111-111111111111";

const program = (opts: { password: string; entraOnly: boolean; sku?: string; ip: string }) =>
  Effect.gen(function* () {
    const group = yield* Azure.Resources.ResourceGroup("rg");
    const server = yield* Azure.Sql.Server("sql", {
      resourceGroup: group.resourceGroupName,
      administratorLogin: "sqladmin",
      administratorLoginPassword: Redacted.make(opts.password),
      entraAdmin: { login: "dba-team", objectId: ADMIN_GROUP },
      entraOnlyAuthentication: opts.entraOnly,
    });
    const db = yield* Azure.Sql.Database("app", {
      resourceGroup: server.resourceGroup,
      server: server.serverName,
      sku: opts.sku,
    });
    const rule = yield* Azure.Sql.FirewallRule("office", {
      resourceGroup: server.resourceGroup,
      server: server.serverName,
      startIpAddress: opts.ip,
    });
    return { server, db, rule };
  });

const get = (id: string) => arm.resources.get(id.toLowerCase());

test.provider(
  "server, database and firewall rule lifecycle",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      // Create.
      const out = yield* stack.deploy(program({ password: "first-P@ss", entraOnly: false, ip: "203.0.113.10" }));
      expect(out.server.fullyQualifiedDomainName).toBe(`${out.server.serverName}.database.windows.net`);
      expect(JSON.stringify(out)).not.toContain("first-P@ss");
      const server = get(out.server.serverId);
      expect(server.properties).toMatchObject({
        administratorLogin: "sqladmin",
        minimalTlsVersion: "1.2",
        publicNetworkAccess: "Enabled",
        administrators: { login: "dba-team", sid: ADMIN_GROUP, azureADOnlyAuthentication: false },
      });
      expect(server.tags["alchemy::password"]).toMatch(/^[0-9a-f]{32}$/);
      expect(server.tags["alchemy::password"]).not.toContain("first");
      expect(get(out.db.databaseId)).toMatchObject({
        location: "eastus",
        sku: { name: "GP_S_Gen5_1" },
        properties: { autoPauseDelay: 60, minCapacity: 0.5 },
      });
      expect(get(out.rule.firewallRuleId).properties).toMatchObject({
        startIpAddress: "203.0.113.10",
        endIpAddress: "203.0.113.10",
      });

      // Identical redeploy: no writes.
      let mark = arm.writes.length;
      yield* stack.deploy(program({ password: "first-P@ss", entraOnly: false, ip: "203.0.113.10" }), { force: true });
      expect(arm.writes.slice(mark)).toEqual([]);

      // In-place update: rotate the password, go Entra-only, rescale, move the rule.
      mark = arm.writes.length;
      const updated = yield* stack.deploy(
        program({ password: "second-P@ss", entraOnly: true, sku: "S0", ip: "203.0.113.20" }),
      );
      const updates = arm.writes.slice(mark);
      expect(updates.filter((w) => w.startsWith("DELETE"))).toEqual([]);
      expect(updated.server.serverId).toBe(out.server.serverId);
      expect(updated.db.databaseId).toBe(out.db.databaseId);
      expect(updates.some((w) => /PATCH .*\/servers\/[^/]+$/i.test(w))).toBe(true);
      expect(updates.some((w) => /PUT .*\/azureADOnlyAuthentications\/Default$/i.test(w))).toBe(true);
      expect(get(out.server.serverId).properties.administratorLoginPassword).toBe("second-P@ss");
      expect(get(out.server.serverId).tags["alchemy::password"]).not.toBe(server.tags["alchemy::password"]);
      expect(get(out.db.databaseId).sku.name).toBe("S0");
      expect(get(out.rule.firewallRuleId).properties.startIpAddress).toBe("203.0.113.20");

      // Settled: no further writes.
      mark = arm.writes.length;
      yield* stack.deploy(program({ password: "second-P@ss", entraOnly: true, sku: "S0", ip: "203.0.113.20" }), { force: true });
      expect(arm.writes.slice(mark)).toEqual([]);

      // Destroy removes everything.
      yield* stack.destroy();
      expect([...arm.resources.keys()]).toEqual([]);
    }),
  { timeout: 60_000 },
);
