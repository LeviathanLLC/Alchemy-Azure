/**
 * Event Hubs lifecycle through the real Alchemy engine and the official
 * `@azure/arm-eventhub` client, against the in-memory fake ARM.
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
    if (/microsoft\.eventhub\/namespaces\/[^/]+$/.test(lower)) {
      body.properties.serviceBusEndpoint = `https://${body.name}.servicebus.windows.net:443/`;
      body.properties.kafkaEnabled = body.sku?.name !== "Basic";
    } else if (/\/eventhubs\/[^/]+$/.test(lower)) {
      const count = body.properties.partitionCount ?? 4;
      body.properties.partitionIds = Array.from({ length: count }, (_, i) => String(i));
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
      }),
    ),
  ),
});

const program = (opts: { tag: string; capacity: number; partitionCount: number; metadata: string }) =>
  Effect.gen(function* () {
    const group = yield* Azure.Resources.ResourceGroup("rg");
    const ns = yield* Azure.EventHubs.Namespace("events", {
      resourceGroup: group.resourceGroupName,
      capacity: opts.capacity,
      disableLocalAuth: true,
      tags: { env: opts.tag },
    });
    const hub = yield* Azure.EventHubs.EventHub("clicks", {
      resourceGroup: ns.resourceGroup,
      namespace: ns.namespaceName,
      partitionCount: opts.partitionCount,
    });
    const consumers = yield* Azure.EventHubs.ConsumerGroup("analytics", {
      resourceGroup: ns.resourceGroup,
      namespace: ns.namespaceName,
      eventHub: hub.eventHubName,
      userMetadata: opts.metadata,
    });
    return {
      namespace: ns.namespaceName,
      namespaceId: ns.namespaceId,
      fqns: ns.fullyQualifiedNamespace,
      endpoint: ns.serviceBusEndpoint,
      kafka: ns.kafkaEnabled,
      hub: hub.eventHubName,
      hubId: hub.eventHubId,
      partitions: hub.partitionIds,
      consumerGroupId: consumers.consumerGroupId,
    };
  });

const get = (id: string) => arm.resources.get(id.toLowerCase());

test.provider(
  "namespace, event hub and consumer group lifecycle",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      // Create.
      const out = yield* stack.deploy(program({ tag: "a", capacity: 1, partitionCount: 4, metadata: "v1" }));
      expect(out.namespace).toMatch(/^[a-zA-Z][a-zA-Z0-9-]{5,49}$/);
      expect(out.fqns).toBe(`${out.namespace}.servicebus.windows.net`);
      expect(out.endpoint).toBe(`https://${out.namespace}.servicebus.windows.net:443/`);
      expect(out.kafka).toBe(true);
      expect(out.partitions).toEqual(["0", "1", "2", "3"]);
      const ns = get(out.namespaceId);
      expect(ns.sku).toMatchObject({ name: "Standard", capacity: 1 });
      expect(ns.properties.disableLocalAuth).toBe(true);
      expect(ns.tags).toMatchObject({ env: "a", "alchemy::id": "events" });
      expect(get(out.consumerGroupId).properties.userMetadata).toBe("v1");

      // Identical redeploy: no writes.
      let mark = arm.writes.length;
      yield* stack.deploy(program({ tag: "a", capacity: 1, partitionCount: 4, metadata: "v1" }), { force: true });
      expect(arm.writes.slice(mark)).toEqual([]);

      // In-place update: namespace capacity + tags, consumer group metadata.
      mark = arm.writes.length;
      const updated = yield* stack.deploy(program({ tag: "b", capacity: 2, partitionCount: 4, metadata: "v2" }));
      const updates = arm.writes.slice(mark);
      expect(updates.filter((w) => w.startsWith("DELETE"))).toEqual([]);
      expect(updated.hubId).toBe(out.hubId);
      expect(get(out.namespaceId).sku.capacity).toBe(2);
      expect(get(out.namespaceId).tags.env).toBe("b");
      expect(get(out.consumerGroupId).properties.userMetadata).toBe("v2");
      expect(updates.some((w) => /PUT .*\/eventhubs\/[^/]+$/i.test(w))).toBe(false);

      // Repartitioning replaces the event hub (generated name → new hub, old deleted).
      const replaced = yield* stack.deploy(program({ tag: "b", capacity: 2, partitionCount: 8, metadata: "v2" }));
      expect(replaced.hub).not.toBe(out.hub);
      expect(get(out.hubId)).toBeUndefined();
      expect(get(replaced.hubId).properties.partitionCount).toBe(8);
      expect(replaced.partitions).toHaveLength(8);
      expect(get(replaced.consumerGroupId)).toBeDefined();

      // Destroy removes everything.
      yield* stack.destroy();
      expect([...arm.resources.keys()]).toEqual([]);
    }),
  { timeout: 60_000 },
);
