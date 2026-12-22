/**
 * Log Analytics, Application Insights (through the generic ARM API), a
 * Container Apps environment logging to the workspace, and Cosmos DB
 * databases, containers and data-plane role assignments, through the real
 * Alchemy engine against the in-memory fake ARM.
 */
import * as Test from "@alchemy.run/test/Bun";
import * as Output from "alchemy/Output";
import { afterAll, expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Azure from "../../src/index.ts";
import { startFakeArm } from "../support/FakeArm.ts";

const arm = startFakeArm({
  enrich: (path, body) => {
    const lower = path.toLowerCase();
    const props = body.properties;
    if (/microsoft\.operationalinsights\/workspaces\/[^/]+$/.test(lower)) {
      props.customerId ??= crypto.randomUUID();
      // Azure lower-cases the SKU name.
      if (props.sku?.name) props.sku.name = String(props.sku.name).toLowerCase();
    } else if (/microsoft\.insights\/components\/[^/]+$/.test(lower)) {
      props.AppId ??= crypto.randomUUID();
      props.InstrumentationKey ??= crypto.randomUUID();
      props.ConnectionString = `InstrumentationKey=${props.InstrumentationKey};IngestionEndpoint=https://eastus.in.applicationinsights.azure.com/`;
    }
  },
  handle: ({ method, path }) => {
    if (method === "POST" && path.toLowerCase().endsWith("/sharedkeys")) {
      return Response.json({ primarySharedKey: "primary-key", secondarySharedKey: "secondary-key" });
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

const program = (o: { retention: number; ttl: number; sampling: number }) =>
  Effect.gen(function* () {
    const group = yield* Azure.Resources.ResourceGroup("rg");
    const resourceGroup = group.resourceGroupName;

    const logs = yield* Azure.Monitor.LogAnalyticsWorkspace("logs", {
      resourceGroup,
      retentionInDays: o.retention,
      dailyQuotaGb: 1,
    });
    const insights = yield* Azure.Monitor.ApplicationInsights("insights", {
      resourceGroup,
      workspaceId: logs.workspaceId,
      samplingPercentage: o.sampling,
    });
    const env = yield* Azure.ContainerApps.ManagedEnvironment("env", {
      resourceGroup,
      logAnalytics: { customerId: logs.customerId, sharedKey: logs.primarySharedKey },
    });

    const identity = yield* Azure.ManagedIdentity.UserAssignedIdentity("app", { resourceGroup });
    const cosmos = yield* Azure.CosmosDB.DatabaseAccount("cosmos", { resourceGroup });
    const db = yield* Azure.CosmosDB.SqlDatabase("db", { resourceGroup, account: cosmos.accountName });
    const orders = yield* Azure.CosmosDB.SqlContainer("orders", {
      resourceGroup,
      account: cosmos.accountName,
      database: db.name,
      partitionKey: "/customerId",
      defaultTtl: o.ttl,
    });
    yield* Azure.CosmosDB.SqlRoleAssignment("app-data", {
      resourceGroup,
      account: cosmos.accountName,
      principalId: identity.principalId,
      scope: Output.interpolate`/dbs/${db.name}`,
    });

    return {
      customerId: logs.customerId,
      key: logs.primarySharedKey,
      connectionString: insights.connectionString,
      env: env.environmentId,
      db: db.name,
      container: orders.name,
      partitionKeyPaths: orders.partitionKeyPaths,
    };
  });

test.provider(
  "monitoring and cosmos data resources",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const out = yield* stack.deploy(program({ retention: 30, ttl: -1, sampling: 100 }));
      expect(out.customerId).toMatch(/^[0-9a-f-]{36}$/);
      expect(Redacted.value(out.key)).toBe("primary-key");
      expect(Redacted.value(out.connectionString)).toMatch(/^InstrumentationKey=/);
      expect(out.partitionKeyPaths).toEqual(["/customerId"]);

      const find = (fragment: string) => [...arm.resources.entries()].find(([k]) => k.includes(fragment))?.[1];
      const env = find("/managedenvironments/");
      expect(env.properties.appLogsConfiguration.logAnalyticsConfiguration.customerId).toBe(out.customerId);
      const assignment = find("/sqlroleassignments/");
      expect(assignment.properties.scope).toMatch(new RegExp(`/databaseAccounts/[^/]+/dbs/${out.db}$`));
      expect(assignment.properties.roleDefinitionId).toMatch(/sqlRoleDefinitions\/00000000-0000-0000-0000-000000000002$/);

      let mark = arm.writes.length;
      yield* stack.deploy(program({ retention: 30, ttl: -1, sampling: 100 }), { force: true });
      expect(arm.writes.slice(mark)).toEqual([]);

      mark = arm.writes.length;
      const updated = yield* stack.deploy(program({ retention: 60, ttl: 3600, sampling: 50 }));
      expect(updated.container).toBe(out.container);
      const writes = arm.writes.slice(mark);
      expect(writes.filter((w) => w.startsWith("DELETE"))).toEqual([]);
      expect(find("/workspaces/").properties.retentionInDays).toBe(60);
      expect(find("/containers/").properties.resource.defaultTtl).toBe(3600);
      expect(find("/components/").properties.SamplingPercentage).toBe(50);

      yield* stack.destroy();
      expect([...arm.resources.keys()]).toEqual([]);
    }),
  { timeout: 120_000 },
);
