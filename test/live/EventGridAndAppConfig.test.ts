/**
 * Live Event Grid and App Configuration (see test/live/Platform.test.ts for
 * how to run live tests):
 *
 *   bun test test/live/EventGridAndAppConfig.test.ts --timeout 3600000
 *
 * Costs: a Basic Service Bus namespace for a few minutes, Event Grid
 * operations (free tier) and a Free App Configuration store (one allowed
 * per subscription).
 */
import { expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Azure from "../../src/index.ts";
import { enabled, lifecycle, test } from "../support/Live.ts";

test.provider.skipIf(!enabled)(
  "eventgrid: system topic, custom topic, subscriptions, app configuration",
  (stack) =>
    lifecycle(
      stack,
      Effect.gen(function* () {
        const group = yield* Azure.Resources.ResourceGroup("eg");
        const resourceGroup = group.resourceGroupName;

        const storage = yield* Azure.Storage.StorageAccount("storage", { resourceGroup });
        const bus = yield* Azure.ServiceBus.Namespace("bus", { resourceGroup, sku: "Basic" });
        const queue = yield* Azure.ServiceBus.Queue("events", { resourceGroup, namespace: bus.namespaceName });

        // Storage events, delivered with the system topic's own identity.
        const system = yield* Azure.EventGrid.SystemTopic("storage-events", {
          resourceGroup,
          source: storage.storageAccountId,
          topicType: "Microsoft.Storage.StorageAccounts",
          systemAssignedIdentity: true,
        });
        yield* Azure.Authorization.RoleAssignment("topic-sends", {
          scope: queue.queueId,
          roleDefinitionId: Azure.Authorization.BuiltInRole.AzureServiceBusDataSender,
          // Set: the topic has a system-assigned identity.
          principalId: system.principalId as unknown as string,
          principalType: "ServicePrincipal",
        });
        const blobs = yield* Azure.EventGrid.EventSubscription("blobs-to-queue", {
          topicId: system.systemTopicId,
          destination: { endpointType: "ServiceBusQueue", resourceId: queue.queueId },
          deliveryIdentity: "SystemAssigned",
          includedEventTypes: ["Microsoft.Storage.BlobCreated"],
          subjectBeginsWith: "/blobServices/default/containers/uploads/",
          maxDeliveryAttempts: 10,
        });

        // A custom topic with an advanced filter, delivered to the same queue with keys.
        const topic = yield* Azure.EventGrid.Topic("orders", { resourceGroup });
        const orders = yield* Azure.EventGrid.EventSubscription("orders-to-queue", {
          topicId: topic.topicId,
          destination: { endpointType: "ServiceBusQueue", resourceId: queue.queueId },
          advancedFilters: [{ operatorType: "NumberGreaterThan", key: "data.total", value: 100 }],
          labels: ["orders"],
        });

        const config = yield* Azure.AppConfiguration.ConfigurationStore("config", { resourceGroup });
        const greeting = yield* Azure.AppConfiguration.KeyValue("greeting", {
          resourceGroup,
          store: config.storeName,
          key: "App:Greeting/Text",
          label: "prod",
          value: "Hello",
          contentType: "text/plain",
          tags: { owner: "alchemy" },
        });
        yield* Azure.AppConfiguration.KeyValue("secret-ref", {
          resourceGroup,
          store: config.storeName,
          key: "App:DbPassword",
          keyVaultSecretUri: "https://example.vault.azure.net/secrets/db-password",
        });

        return {
          resourceGroup,
          endpoint: topic.endpoint,
          blobs: blobs.eventSubscriptionId,
          orders: orders.eventSubscriptionId,
          configEndpoint: config.endpoint,
          greeting: greeting.keyValueId,
        };
      }),
      (out) => {
        expect(out.endpoint).toMatch(/\.eventgrid\.azure\.net\/api\/events$/);
        expect(out.blobs).toMatch(/\/systemTopics\/[^/]+\/eventSubscriptions\//i);
        expect(out.orders).toMatch(/\/topics\/[^/]+\/providers\/Microsoft\.EventGrid\/eventSubscriptions\//i);
        expect(out.configEndpoint).toMatch(/\.azconfig\.io$/);
        expect(out.greeting).toMatch(/\/keyValues\/App~3AGreeting~2FText\$prod$/i);
      },
    ),
  { timeout: 3_600_000 },
);
