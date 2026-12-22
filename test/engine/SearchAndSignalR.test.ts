/**
 * Azure AI Search, SignalR, Web PubSub and Web PubSub hubs, through the real
 * Alchemy engine against the in-memory fake ARM.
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
    if (/microsoft\.search\/searchservices\/[^/]+$/.test(lower)) {
      props.endpoint = `https://${name}.search.windows.net/`;
      props.status = "running";
    } else if (/microsoft\.signalrservice\/signalr\/[^/]+$/.test(lower)) {
      props.hostName = `${name}.service.signalr.net`;
    } else if (/microsoft\.signalrservice\/webpubsub\/[^/]+$/.test(lower)) {
      props.hostName = `${name}.webpubsub.azure.com`;
    } else if (/microsoft\.signalrservice\/webpubsub\/[^/]+\/hubs\/[^/]+$/.test(lower)) {
      return;
    }
    if (String(body.identity?.type ?? "").includes("SystemAssigned")) body.identity.principalId ??= crypto.randomUUID();
    else if (body.identity) delete body.identity.principalId;
  },
  handle: ({ method, path }) => {
    const lower = path.toLowerCase();
    if (method === "POST" && lower.endsWith("/listadminkeys")) {
      return Response.json({ primaryKey: "admin-key", secondaryKey: "admin-key-2" });
    }
    if (lower.endsWith("/listquerykeys")) {
      return Response.json({ value: [{ name: null, key: "query-key" }] });
    }
    if (method === "POST" && lower.endsWith("/listkeys")) {
      return Response.json({ primaryKey: "k1", primaryConnectionString: "Endpoint=https://x;AccessKey=k1;Version=1.0;" });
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

const program = (o: { replicas: number; mode: "Default" | "Serverless"; origins: string[]; events: Array<"connected" | "disconnected"> }) =>
  Effect.gen(function* () {
    const group = yield* Azure.Resources.ResourceGroup("rg");
    const resourceGroup = group.resourceGroupName;
    const search = yield* Azure.Search.SearchService("search", {
      resourceGroup,
      sku: "basic",
      replicaCount: o.replicas,
      aadAuthFailureMode: "http401WithBearerChallenge",
      semanticSearch: "free",
      systemAssignedIdentity: true,
    });
    const signalr = yield* Azure.SignalR.SignalR("realtime", {
      resourceGroup,
      serviceMode: o.mode,
      corsAllowedOrigins: o.origins,
      features: { enableConnectivityLogs: true },
      upstream: o.mode === "Serverless" ? [{ urlTemplate: "https://example.com/api/{hub}/{event}" }] : [],
    });
    const pubsub = yield* Azure.SignalR.WebPubSub("pubsub", { resourceGroup });
    const hub = yield* Azure.SignalR.WebPubSubHub("chat", {
      resourceGroup,
      webPubSub: pubsub.webPubSubName,
      eventHandlers: [{ urlTemplate: "https://example.com/eventhandler/{event}", userEventPattern: "*", systemEvents: o.events }],
    });
    return {
      searchEndpoint: search.endpoint,
      adminKey: search.primaryAdminKey,
      queryKey: search.queryKey,
      searchPrincipal: search.principalId,
      signalrEndpoint: signalr.endpoint,
      signalrConnection: signalr.primaryConnectionString,
      pubsubEndpoint: pubsub.endpoint,
      hub: hub.hubName,
    };
  });

test.provider(
  "search, signalr and web pubsub",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const v1 = { replicas: 1, mode: "Default" as const, origins: ["*"], events: ["connected" as const] };
      const out = yield* stack.deploy(program(v1));
      expect(out.searchEndpoint).toMatch(/^https:\/\/[^/]+\.search\.windows\.net$/);
      expect(Redacted.value(out.adminKey)).toBe("admin-key");
      expect(Redacted.value(out.queryKey)).toBe("query-key");
      expect(out.searchPrincipal).toMatch(/^[0-9a-f-]{36}$/);
      expect(out.signalrEndpoint).toMatch(/^https:\/\/[^/]+\.service\.signalr\.net$/);
      expect(Redacted.value(out.signalrConnection)).toMatch(/^Endpoint=/);
      expect(out.pubsubEndpoint).toMatch(/\.webpubsub\.azure\.com$/);
      expect(out.hub).toMatch(/^[A-Za-z][A-Za-z0-9_]*$/);

      const find = (fragment: string) => [...arm.resources.entries()].find(([k]) => k.includes(fragment))?.[1];
      const search = find("/searchservices/");
      expect(search.properties.authOptions).toEqual({ aadOrApiKey: { aadAuthFailureMode: "http401WithBearerChallenge" } });
      const signalr = find("/signalr/");
      expect(signalr.properties.features).toContainEqual({ flag: "ServiceMode", value: "Default" });
      expect(signalr.properties.features).toContainEqual({ flag: "EnableConnectivityLogs", value: "True" });

      let mark = arm.writes.length;
      yield* stack.deploy(program(v1), { force: true });
      expect(arm.writes.slice(mark)).toEqual([]);

      mark = arm.writes.length;
      const v2 = { replicas: 2, mode: "Serverless" as const, origins: ["https://app.example.com"], events: ["connected" as const, "disconnected" as const] };
      const updated = yield* stack.deploy(program(v2));
      const writes = arm.writes.slice(mark);
      expect(writes.filter((w) => w.startsWith("DELETE"))).toEqual([]);
      expect(updated.searchPrincipal).toBe(out.searchPrincipal);
      expect(find("/searchservices/").properties.replicaCount).toBe(2);
      expect(find("/signalr/").properties.features).toContainEqual({ flag: "ServiceMode", value: "Serverless" });
      expect(find("/signalr/").properties.upstream.templates).toHaveLength(1);
      expect(find("/hubs/").properties.eventHandlers[0].systemEvents).toEqual(["connected", "disconnected"]);
      expect(writes.some((w) => w.toLowerCase().includes("/webpubsub/") && !w.toLowerCase().includes("/hubs/"))).toBe(false);

      mark = arm.writes.length;
      yield* stack.deploy(program(v2), { force: true });
      expect(arm.writes.slice(mark)).toEqual([]);

      yield* stack.destroy();
      expect([...arm.resources.keys()]).toEqual([]);
    }),
  { timeout: 120_000 },
);
