/**
 * Live: a Burstable MySQL flexible server (public access), a database, a
 * firewall rule and a server parameter. Bills by the hour (B1ms, about two
 * cents) for the ~15 minutes it runs.
 *
 *   AZURE_TOKEN_CREDENTIALS=AzureCliCredential ALCHEMY_AZURE_LIVE=1 \
 *   AZURE_SUBSCRIPTION_ID=... AZURE_LOCATION=eastus2 \
 *   bun test test/live/MySQL.test.ts --timeout 3600000
 *
 * AZURE_MYSQL_LOCATION puts the server elsewhere when a region has no
 * Burstable capacity for the subscription.
 */
import { expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { randomBytes } from "node:crypto";
import * as Azure from "../../src/index.ts";
import { enabled, lifecycle, location, test } from "../support/Live.ts";

// Generated once: a new value on each deploy would (correctly) rotate the password.
const password = `Aa1!${randomBytes(12).toString("base64url")}`;
const mysqlLocation = process.env.AZURE_MYSQL_LOCATION ?? location;

test.provider.skipIf(!enabled)("mysql: flexible server, database, firewall rule and parameter", (stack) =>
  lifecycle(
    stack,
    Effect.gen(function* () {
      const group = yield* Azure.Resources.ResourceGroup("rg");
      const server = yield* Azure.MySQL.Server("mysql", {
        resourceGroup: group.resourceGroupName,
        location: mysqlLocation,
        administratorLogin: "mysqladmin",
        administratorLoginPassword: Redacted.make(password),
      });
      const db = yield* Azure.MySQL.Database("app", {
        resourceGroup: server.resourceGroup,
        server: server.serverName,
      });
      yield* Azure.MySQL.FirewallRule("office", {
        resourceGroup: server.resourceGroup,
        server: server.serverName,
        startIpAddress: "203.0.113.10",
      });
      const tls = yield* Azure.MySQL.Configuration("tz", {
        resourceGroup: server.resourceGroup,
        server: server.serverName,
        name: "time_zone",
        value: "+00:00",
      });
      return {
        resourceGroup: group.resourceGroupName,
        fqdn: server.fullyQualifiedDomainName,
        version: server.version,
        publicNetworkAccess: server.publicNetworkAccess,
        db: db.name,
        charset: db.charset,
        tz: tls.value,
      };
    }),
    (out) => {
      expect(out.fqdn).toMatch(/\.mysql\.database\.azure\.com$/);
      expect(out.version).toBe("8.4");
      expect(out.publicNetworkAccess).toBe("Enabled");
      expect(out.charset).toBe("utf8mb4");
      expect(out.tz).toBe("+00:00");
    },
  ),
);
