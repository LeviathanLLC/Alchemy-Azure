/**
 * MySQL flexible server lifecycle through the real Alchemy engine and the
 * official `@azure/arm-mysql-flexible` client, against the in-memory fake ARM.
 */
import * as Test from "@alchemy.run/test/Bun";
import { afterAll, expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Azure from "../../src/index.ts";
import { startFakeArm } from "../support/FakeArm.ts";

const apiVersions = new Set<string>();

const arm = startFakeArm({
  enrich: (path, body) => {
    if (/microsoft\.dbformysql\/flexibleservers\/[^/]+$/i.test(path)) {
      body.properties.fullyQualifiedDomainName = `${body.name}.mysql.database.azure.com`;
      body.properties.network ??= { publicNetworkAccess: "Enabled" };
      // Azure assigns IOPS and turns on auto-grow by itself.
      body.properties.storage = { iops: 360, autoGrow: "Enabled", ...body.properties.storage };
    }
  },
  // Every server parameter exists with its default: seed them on first read.
  handle: ({ method, path, body }, resources) => {
    const match = path.match(/^(.*\/flexibleServers\/[^/]+)\/configurations\/([^/]+)$/i);
    if (!match) return undefined;
    const key = path.toLowerCase();
    if (!resources.has(match[1]!.toLowerCase())) return undefined;
    const current = resources.get(key) ?? {
      id: path,
      name: match[2],
      type: "Microsoft.DBforMySQL/flexibleServers/configurations",
      properties: { value: "ON", defaultValue: "ON", source: "system-default", isConfigPendingRestart: "False" },
    };
    if (method === "PATCH" || method === "PUT") {
      current.properties = { ...current.properties, ...body.properties, provisioningState: "Succeeded" };
    }
    resources.set(key, current);
    return Response.json(current);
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
        // Runs after the client's own per-call policies: sees the api-version actually sent.
        additionalPolicies: [
          {
            position: "perRetry",
            policy: {
              name: "recordMySqlApiVersion",
              sendRequest: (request, next) => {
                const url = new URL(request.url);
                if (/dbformysql\/flexibleservers/i.test(url.pathname)) apiVersions.add(url.searchParams.get("api-version") ?? "");
                return next(request);
              },
            },
          },
        ],
      }),
    ),
  ),
});

const program = (opts: {
  password: string;
  sku?: string;
  tier?: "Burstable" | "GeneralPurpose";
  collation?: string;
  ip: string;
  tls: string;
}) =>
  Effect.gen(function* () {
    const group = yield* Azure.Resources.ResourceGroup("rg");
    const server = yield* Azure.MySQL.Server("mysql", {
      resourceGroup: group.resourceGroupName,
      administratorLogin: "mysqladmin",
      administratorLoginPassword: Redacted.make(opts.password),
      sku: opts.sku,
      tier: opts.tier,
    });
    const db = yield* Azure.MySQL.Database("app", {
      resourceGroup: server.resourceGroup,
      server: server.serverName,
      collation: opts.collation,
    });
    const rule = yield* Azure.MySQL.FirewallRule("office", {
      resourceGroup: server.resourceGroup,
      server: server.serverName,
      startIpAddress: opts.ip,
    });
    const tls = yield* Azure.MySQL.Configuration("tls", {
      resourceGroup: server.resourceGroup,
      server: server.serverName,
      name: "require_secure_transport",
      value: opts.tls,
    });
    return { server, db, rule, tls };
  });

const get = (id: string) => arm.resources.get(id.toLowerCase());

test.provider(
  "mysql flexible server, database, firewall rule and configuration lifecycle",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      // Create.
      const out = yield* stack.deploy(program({ password: "first-P@ss", ip: "203.0.113.10", tls: "OFF" }));
      expect([...apiVersions]).toEqual(["2023-12-30"]);
      expect(out.server.fullyQualifiedDomainName).toBe(`${out.server.serverName}.mysql.database.azure.com`);
      expect(out.server.version).toBe("8.4");
      expect(out.server.publicNetworkAccess).toBe("Enabled");
      expect(JSON.stringify(out)).not.toContain("first-P@ss");
      const server = get(out.server.serverId);
      expect(server).toMatchObject({
        sku: { name: "Standard_B1ms", tier: "Burstable" },
        properties: {
          version: "8.4",
          administratorLogin: "mysqladmin",
          storage: { storageSizeGB: 20 },
          backup: { backupRetentionDays: 7, geoRedundantBackup: "Disabled" },
        },
      });
      expect(server.tags["alchemy::password"]).toMatch(/^[0-9a-f]{32}$/);
      expect(out.db.name).toMatch(/^[a-z0-9_]+$/);
      expect(get(out.db.databaseId).properties).toEqual(
        expect.objectContaining({ charset: "utf8mb4", collation: "utf8mb4_0900_ai_ci" }),
      );
      expect(out.tls.value).toBe("OFF");
      expect(out.tls.defaultValue).toBe("ON");

      // Identical redeploy: no writes (Azure's own IOPS and auto-grow, and "off" vs "OFF", aren't drift).
      let mark = arm.writes.length;
      yield* stack.deploy(program({ password: "first-P@ss", ip: "203.0.113.10", tls: "off" }), { force: true });
      expect(arm.writes.slice(mark)).toEqual([]);

      // In-place update: resize, rotate the password, move the rule, change the parameter.
      mark = arm.writes.length;
      const updated = yield* stack.deploy(
        program({ password: "second-P@ss", sku: "Standard_D2ds_v4", tier: "GeneralPurpose", ip: "203.0.113.20", tls: "ON" }),
      );
      const updates = arm.writes.slice(mark);
      expect(updates.filter((w) => w.startsWith("DELETE"))).toEqual([]);
      expect(updated.server.serverId).toBe(out.server.serverId);
      expect(get(out.server.serverId).sku).toEqual({ name: "Standard_D2ds_v4", tier: "GeneralPurpose" });
      expect(get(out.server.serverId).properties.administratorLoginPassword).toBe("second-P@ss");
      expect(get(out.rule.firewallRuleId).properties.startIpAddress).toBe("203.0.113.20");
      expect(get(out.tls.configurationId).properties.value).toBe("ON");

      // Changing the collation replaces the database.
      const replaced = yield* stack.deploy(
        program({
          password: "second-P@ss",
          sku: "Standard_D2ds_v4",
          tier: "GeneralPurpose",
          collation: "utf8mb4_bin",
          ip: "203.0.113.20",
          tls: "ON",
        }),
      );
      expect(replaced.db.name).not.toBe(out.db.name);
      expect(get(out.db.databaseId)).toBeUndefined();
      expect(get(replaced.db.databaseId).properties.collation).toBe("utf8mb4_bin");

      // Destroy removes everything (the parameter goes with its server).
      yield* stack.destroy();
      expect([...arm.resources.keys()]).toEqual([]);
    }),
  { timeout: 60_000 },
);
