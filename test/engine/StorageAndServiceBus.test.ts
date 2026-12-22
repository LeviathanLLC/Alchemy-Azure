/**
 * Storage queues, tables, file shares and lifecycle policies, and Service
 * Bus topics and subscriptions with filter rules, through the real Alchemy
 * engine against the in-memory fake ARM.
 */
import * as Test from "@alchemy.run/test/Bun";
import { afterAll, expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Azure from "../../src/index.ts";
import { startFakeArm } from "../support/FakeArm.ts";

const arm = startFakeArm({
  enrich: (path, body) => {
    const lower = path.toLowerCase();
    const props = body.properties;
    if (/\/fileservices\/default\/shares\/[^/]+$/.test(lower)) {
      // Azure fills in the account defaults.
      props.shareQuota ??= 5120;
      props.accessTier ??= "TransactionOptimized";
    }
  },
  handle: ({ method, path }, resources) => {
    // Azure gives every new subscription a match-all `$Default` rule.
    const lower = path.toLowerCase();
    if (method === "PUT" && /\/topics\/[^/]+\/subscriptions\/[^/]+$/.test(lower) && !resources.has(lower)) {
      const rulePath = `${path}/rules/$Default`;
      resources.set(rulePath.toLowerCase(), {
        id: rulePath,
        name: "$Default",
        type: "Microsoft.ServiceBus/namespaces/topics/subscriptions/rules",
        properties: { filterType: "SqlFilter", sqlFilter: { sqlExpression: "1=1", compatibilityLevel: 20 }, action: {} },
      });
    }
    // Queue and table deletes answer 204 with no body.
    if (method === "DELETE" && /\/(queueservices|tableservices)\/default\/[^/]+\/[^/]+$/.test(lower)) {
      resources.delete(lower);
      return new Response(null, { status: 204 });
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

const program = (o: { coolDays: number; quota: number; maxDelivery: number; region: string; keepDefault: boolean }) =>
  Effect.gen(function* () {
    const group = yield* Azure.Resources.ResourceGroup("rg");
    const resourceGroup = group.resourceGroupName;

    const account = yield* Azure.Storage.StorageAccount("data", { resourceGroup });
    const storageAccount = account.storageAccountName;
    const jobs = yield* Azure.Storage.Queue("jobs", { resourceGroup, storageAccount, metadata: { team: "core" } });
    const sessions = yield* Azure.Storage.Table("sessions", { resourceGroup, storageAccount });
    const media = yield* Azure.Storage.FileShare("media", { resourceGroup, storageAccount, quotaGiB: o.quota });
    const lifecycle = yield* Azure.Storage.ManagementPolicy("lifecycle", {
      resourceGroup,
      storageAccount,
      rules: [
        {
          name: "age-out-logs",
          prefixMatch: ["logs/"],
          baseBlob: {
            tierToCool: { daysAfterModificationGreaterThan: o.coolDays },
            delete: { daysAfterModificationGreaterThan: 365 },
          },
        },
      ],
    });

    const bus = yield* Azure.ServiceBus.Namespace("bus", { resourceGroup });
    const orders = yield* Azure.ServiceBus.Topic("orders", {
      resourceGroup,
      namespace: bus.namespaceName,
      requiresDuplicateDetection: true,
    });
    const eu = yield* Azure.ServiceBus.Subscription("eu", {
      resourceGroup,
      namespace: bus.namespaceName,
      topic: orders.topicName,
      maxDeliveryCount: o.maxDelivery,
      rules: [
        { name: "region", sqlFilter: `region = '${o.region}'`, action: "SET routed = 'yes'" },
        { name: "vip", correlationFilter: { subject: "vip", properties: { tier: "gold" } } },
        ...(o.keepDefault ? [{ name: "$Default", sqlFilter: "1=1" }] : []),
      ],
    });
    const all = yield* Azure.ServiceBus.Subscription("all", {
      resourceGroup,
      namespace: bus.namespaceName,
      topic: orders.topicName,
    });

    return {
      queue: jobs.queueName,
      table: sessions.tableName,
      share: media.shareName,
      quota: media.quotaGiB,
      tier: media.accessTier,
      policyRules: lifecycle.ruleNames,
      euRules: eu.ruleNames,
      allRules: all.ruleNames,
      topic: orders.topicName,
    };
  });

test.provider(
  "storage queues, tables, shares, lifecycle and service bus topics",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const v1 = { coolDays: 30, quota: 100, maxDelivery: 10, region: "eu", keepDefault: false };
      const out = yield* stack.deploy(program(v1));
      expect(out.table).toMatch(/^[a-z][a-z0-9]+$/);
      expect(out.quota).toBe(100);
      expect(out.tier).toBe("TransactionOptimized");
      expect(out.policyRules).toEqual(["age-out-logs"]);
      // Listing rules replaces Azure's `$Default`; no rules leaves it alone.
      expect(out.euRules).toEqual(["region", "vip"]);
      expect(out.allRules).toEqual(["$Default"]);

      const find = (fragment: string) => [...arm.resources.entries()].find(([k]) => k.includes(fragment))?.[1];
      const rule = [...arm.resources.entries()].find(([k]) => k.endsWith("/rules/vip"))?.[1];
      expect(rule.properties.correlationFilter).toMatchObject({ label: "vip", properties: { tier: "gold" } });

      let mark = arm.writes.length;
      yield* stack.deploy(program(v1), { force: true });
      expect(arm.writes.slice(mark)).toEqual([]);

      mark = arm.writes.length;
      const updated = yield* stack.deploy(
        program({ coolDays: 60, quota: 200, maxDelivery: 5, region: "us", keepDefault: true }),
      );
      expect(updated.share).toBe(out.share);
      expect(updated.quota).toBe(200);
      expect(updated.euRules).toEqual(["$Default", "region", "vip"]);
      const writes = arm.writes.slice(mark);
      expect(writes.filter((w) => w.startsWith("DELETE"))).toEqual([]);
      expect(find("/managementpolicies/").properties.policy.rules[0].definition.actions.baseBlob.tierToCool)
        .toEqual({ daysAfterModificationGreaterThan: 60 });
      const region = [...arm.resources.entries()].find(([k]) => k.endsWith("/rules/region"))?.[1];
      expect(region.properties.sqlFilter.sqlExpression).toBe("region = 'us'");

      // Dropping a listed rule deletes it.
      mark = arm.writes.length;
      yield* stack.deploy(program({ coolDays: 60, quota: 200, maxDelivery: 5, region: "us", keepDefault: false }));
      expect(arm.writes.slice(mark).filter((w) => w.startsWith("DELETE"))).toEqual([
        expect.stringMatching(/\/rules\/\$Default$/),
      ]);

      yield* stack.destroy();
      expect([...arm.resources.keys()]).toEqual([]);
    }),
  { timeout: 120_000 },
);
