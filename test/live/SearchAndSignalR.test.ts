/**
 * Live: a Free Azure AI Search service, a Free SignalR service (serverless,
 * with CORS and an upstream), and a Free Web PubSub service with a hub.
 * Free tiers cost nothing; each allows one per subscription (Search) or per
 * subscription and region (SignalR, Web PubSub).
 *
 *   AZURE_TOKEN_CREDENTIALS=AzureCliCredential ALCHEMY_AZURE_LIVE=1 \
 *   AZURE_SUBSCRIPTION_ID=... AZURE_LOCATION=eastus2 \
 *   bun test test/live/SearchAndSignalR.test.ts --timeout 3600000
 */
import { expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Azure from "../../src/index.ts";
import { enabled, lifecycle, test } from "../support/Live.ts";

test.provider.skipIf(!enabled)("realtime: free search, signalr and web pubsub with a hub", (stack) =>
  lifecycle(
    stack,
    Effect.gen(function* () {
      const group = yield* Azure.Resources.ResourceGroup("rg");
      const resourceGroup = group.resourceGroupName;
      // eastus2 answered InsufficientResourcesAvailable for new search services.
      const search = yield* Azure.Search.SearchService("search", {
        resourceGroup,
        location: process.env.AZURE_SEARCH_LOCATION ?? "eastus",
        aadAuthFailureMode: "http401WithBearerChallenge",
      });
      const signalr = yield* Azure.SignalR.SignalR("realtime", {
        resourceGroup,
        serviceMode: "Serverless",
        corsAllowedOrigins: ["https://app.example.com"],
        features: { enableConnectivityLogs: true },
        upstream: [{ urlTemplate: "https://example.com/api/{hub}/{event}", hubPattern: "chat" }],
      });
      const pubsub = yield* Azure.SignalR.WebPubSub("pubsub", { resourceGroup });
      const hub = yield* Azure.SignalR.WebPubSubHub("chat", {
        resourceGroup,
        webPubSub: pubsub.webPubSubName,
        name: "chat",
        eventHandlers: [
          { urlTemplate: "https://example.com/eventhandler/{event}", userEventPattern: "*", systemEvents: ["connected", "disconnected"] },
        ],
        webSocketKeepAliveIntervalInSeconds: 30,
      });
      return {
        resourceGroup,
        searchEndpoint: search.endpoint,
        adminKey: search.primaryAdminKey,
        queryKey: search.queryKey,
        signalrEndpoint: signalr.endpoint,
        signalrConnection: signalr.primaryConnectionString,
        pubsubEndpoint: pubsub.endpoint,
        pubsubConnection: pubsub.primaryConnectionString,
        hub: hub.hubName,
      };
    }),
    (out) => {
      expect(out.searchEndpoint).toMatch(/^https:\/\/[^/]+\.search\.windows\.net$/);
      expect(Redacted.value(out.adminKey as Redacted.Redacted<string>).length).toBeGreaterThan(20);
      expect(Redacted.value(out.queryKey as Redacted.Redacted<string>).length).toBeGreaterThan(20);
      expect(out.signalrEndpoint).toMatch(/^https:\/\/[^/]+\.service\.signalr\.net$/);
      expect(Redacted.value(out.signalrConnection)).toMatch(/^Endpoint=https:/);
      expect(out.pubsubEndpoint).toMatch(/^https:\/\/[^/]+\.webpubsub\.azure\.com$/);
      expect(Redacted.value(out.pubsubConnection)).toMatch(/^Endpoint=https:/);
      expect(out.hub).toBe("chat");
    },
  ),
);
