/**
 * PostgreSQL flexible server lifecycle through the real Alchemy engine and
 * the official `@azure/arm-postgresql-flexible` client, against the
 * in-memory fake ARM.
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
    if (/microsoft\.dbforpostgresql\/flexibleservers\/[^/]+$/i.test(path)) {
      body.properties.fullyQualifiedDomainName = `${body.name}.postgres.database.azure.com`;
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

const ADMIN = "22222222-2222-4222-8222-222222222222";

const program = (opts: { password: string; sku?: string; tier?: "Burstable" | "GeneralPurpose"; collation?: string; ip: string }) =>
  Effect.gen(function* () {
    const group = yield* Azure.Resources.ResourceGroup("rg");
    const server = yield* Azure.PostgreSQL.Server("pg", {
      resourceGroup: group.resourceGroupName,
      administratorLogin: "pgadmin",
      administratorLoginPassword: Redacted.make(opts.password),
      entraAdmin: { principalName: "dba-team", objectId: ADMIN },
      sku: opts.sku,
      tier: opts.tier,
    });
    const db = yield* Azure.PostgreSQL.Database("app", {
      resourceGroup: server.resourceGroup,
      server: server.serverName,
      collation: opts.collation,
    });
    const rule = yield* Azure.PostgreSQL.FirewallRule("office", {
      resourceGroup: server.resourceGroup,
      server: server.serverName,
      startIpAddress: opts.ip,
    });
    return { server, db, rule };
  });

const get = (id: string) => arm.resources.get(id.toLowerCase());

test.provider(
  "flexible server, database and firewall rule lifecycle",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      // Create.
      const out = yield* stack.deploy(program({ password: "first-P@ss", ip: "203.0.113.10" }));
      expect(out.server.fullyQualifiedDomainName).toBe(`${out.server.serverName}.postgres.database.azure.com`);
      expect(out.server.version).toBe("17");
      expect(JSON.stringify(out)).not.toContain("first-P@ss");
      const server = get(out.server.serverId);
      expect(server).toMatchObject({
        sku: { name: "Standard_B1ms", tier: "Burstable" },
        properties: {
          version: "17",
          storage: { storageSizeGB: 32 },
          backup: { backupRetentionDays: 7 },
          network: { publicNetworkAccess: "Enabled" },
          authConfig: { activeDirectoryAuth: "Enabled", passwordAuth: "Enabled", tenantId: arm.tenantId },
        },
      });
      expect(server.tags["alchemy::password"]).toMatch(/^[0-9a-f]{32}$/);
      expect(get(`${out.server.serverId}/administrators/${ADMIN}`).properties).toMatchObject({
        principalName: "dba-team",
        principalType: "Group",
      });
      expect(out.db.name).toMatch(/^[a-z0-9_]+$/);
      expect(get(out.db.databaseId).properties).toEqual(
        expect.objectContaining({ charset: "UTF8", collation: "en_US.utf8" }),
      );

      // Identical redeploy: no writes.
      let mark = arm.writes.length;
      yield* stack.deploy(program({ password: "first-P@ss", ip: "203.0.113.10" }), { force: true });
      expect(arm.writes.slice(mark)).toEqual([]);

      // In-place update: resize, rotate the password, move the rule.
      mark = arm.writes.length;
      const updated = yield* stack.deploy(
        program({ password: "second-P@ss", sku: "Standard_D2ds_v5", tier: "GeneralPurpose", ip: "203.0.113.20" }),
      );
      const updates = arm.writes.slice(mark);
      expect(updates.filter((w) => w.startsWith("DELETE"))).toEqual([]);
      expect(updated.server.serverId).toBe(out.server.serverId);
      expect(get(out.server.serverId).sku).toEqual({ name: "Standard_D2ds_v5", tier: "GeneralPurpose" });
      expect(get(out.server.serverId).properties.administratorLoginPassword).toBe("second-P@ss");
      expect(get(out.rule.firewallRuleId).properties.startIpAddress).toBe("203.0.113.20");

      // Changing the collation replaces the database.
      const replaced = yield* stack.deploy(
        program({ password: "second-P@ss", sku: "Standard_D2ds_v5", tier: "GeneralPurpose", collation: "C", ip: "203.0.113.20" }),
      );
      expect(replaced.db.name).not.toBe(out.db.name);
      expect(get(out.db.databaseId)).toBeUndefined();
      expect(get(replaced.db.databaseId).properties.collation).toBe("C");

      // Destroy removes everything.
      yield* stack.destroy();
      expect([...arm.resources.keys()]).toEqual([]);
    }),
  { timeout: 60_000 },
);
