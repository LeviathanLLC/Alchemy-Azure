/**
 * Event Grid custom and system topics with event subscriptions, and an App
 * Configuration store with key-values, through the real Alchemy engine
 * against the in-memory fake ARM.
 */
import * as Test from "@alchemy.run/test/Bun";
import * as Output from "alchemy/Output";
import { afterAll, expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Azure from "../../src/index.ts";
import { keyValueName } from "../../src/AppConfiguration/KeyValue.ts";
import { startFakeArm } from "../support/FakeArm.ts";

const arm = startFakeArm({
  enrich: (path, body) => {
    const lower = path.toLowerCase();
    const props = body.properties;
    if (String(body.identity?.type ?? "").includes("SystemAssigned")) body.identity.principalId ??= crypto.randomUUID();
    if (/microsoft\.eventgrid\/topics\/[^/]+$/.test(lower)) {
      props.endpoint = `https://${body.name}.eastus-1.eventgrid.azure.net/api/events`;
    } else if (/microsoft\.eventgrid\/(systemtopics\/[^/]+\/)?eventsubscriptions\/[^/]+$/.test(lower)) {
      // Azure never returns a webhook's full URL, only its base.
      const destination = props.deliveryWithResourceIdentity?.destination ?? props.destination;
      if (destination?.endpointType === "WebHook" && destination.properties?.endpointUrl) {
        destination.properties.endpointBaseUrl = destination.properties.endpointUrl.split("?")[0];
        delete destination.properties.endpointUrl;
      }
      // Azure fills in every event type when none is given.
      props.filter.includedEventTypes ??= ["Microsoft.Storage.BlobCreated", "Microsoft.Storage.BlobDeleted"];
    } else if (/microsoft\.appconfiguration\/configurationstores\/[^/]+$/.test(lower)) {
      props.endpoint = `https://${body.name}.azconfig.io`;
      // Azure lower-cases the SKU.
      body.sku.name = String(body.sku.name).toLowerCase();
    } else if (/\/keyvalues\/[^/]+$/.test(lower)) {
      props.key = body.name.split("$")[0];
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

const program = (o: { attempts: number; greeting: string; localAuth: boolean; hookKey: string }) =>
  Effect.gen(function* () {
    const group = yield* Azure.Resources.ResourceGroup("rg");
    const resourceGroup = group.resourceGroupName;

    const storage = yield* Azure.Storage.StorageAccount("storage", { resourceGroup });
    const bus = yield* Azure.ServiceBus.Namespace("bus", { resourceGroup, sku: "Basic" });
    const queue = yield* Azure.ServiceBus.Queue("events", { resourceGroup, namespace: bus.namespaceName });

    const system = yield* Azure.EventGrid.SystemTopic("storage-events", {
      resourceGroup,
      source: storage.storageAccountId,
      topicType: "Microsoft.Storage.StorageAccounts",
      systemAssignedIdentity: true,
    });
    // Granted to the topic's identity: must survive every non-identity update of the topic.
    yield* Azure.Authorization.RoleAssignment("topic-sends", {
      scope: queue.queueId,
      roleDefinitionId: Azure.Authorization.BuiltInRole.AzureServiceBusDataSender,
      principalId: system.principalId as unknown as string,
      principalType: "ServicePrincipal",
    });
    yield* Azure.EventGrid.EventSubscription("blobs-to-queue", {
      topicId: system.systemTopicId,
      destination: { endpointType: "ServiceBusQueue", resourceId: queue.queueId },
      deliveryIdentity: "SystemAssigned",
      subjectBeginsWith: "/blobServices/default/containers/uploads/",
      maxDeliveryAttempts: o.attempts,
    });

    const topic = yield* Azure.EventGrid.Topic("orders", { resourceGroup, disableLocalAuth: !o.localAuth });
    const hook = yield* Azure.EventGrid.EventSubscription("orders-hook", {
      topicId: topic.topicId,
      includedEventTypes: ["Orders.Created"],
      advancedFilters: [{ operatorType: "NumberGreaterThan", key: "data.total", value: 100 }],
      destination: { endpointType: "WebHook", endpointUrl: `https://hooks.example.com/orders?code=${o.hookKey}` },
      labels: ["orders"],
    });

    const config = yield* Azure.AppConfiguration.ConfigurationStore("config", {
      resourceGroup,
      disableLocalAuth: !o.localAuth,
      armAuthenticationMode: o.localAuth ? "Local" : "Pass-through",
    });
    const greeting = yield* Azure.AppConfiguration.KeyValue("greeting", {
      resourceGroup,
      store: config.storeName,
      key: "App:Greeting/Text",
      label: "prod",
      value: o.greeting,
    });
    yield* Azure.AppConfiguration.KeyValue("secret-ref", {
      resourceGroup,
      store: config.storeName,
      key: "App:DbPassword",
      keyVaultSecretUri: "https://vault.vault.azure.net/secrets/db-password",
    });

    return {
      endpoint: topic.endpoint,
      systemTopicId: system.systemTopicId,
      principalId: system.principalId,
      hookId: hook.eventSubscriptionId,
      configEndpoint: config.endpoint,
      greetingId: greeting.keyValueId,
      store: Output.interpolate`${config.storeName}`,
    };
  });

test.provider(
  "event grid topics and subscriptions, app configuration",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = { attempts: 30, greeting: "Hello", localAuth: true, hookKey: "k1" };
      const out = yield* stack.deploy(program(first));
      expect(out.endpoint).toMatch(/\.eventgrid\.azure\.net\/api\/events$/);
      expect(out.configEndpoint).toMatch(/\.azconfig\.io$/);
      expect(out.hookId).toMatch(/\/providers\/Microsoft\.EventGrid\/topics\/[^/]+\/providers\/Microsoft\.EventGrid\/eventSubscriptions\//i);
      expect(out.greetingId.endsWith(`/keyValues/${keyValueName("App:Greeting/Text", "prod")}`)).toBe(true);
      expect(keyValueName("App:Greeting/Text", "prod")).toBe("App~3AGreeting~2FText$prod");

      const find = (fragment: string) => [...arm.resources.entries()].find(([k]) => k.includes(fragment))?.[1];
      const sub = find("/systemtopics/")
        ? [...arm.resources.entries()].find(([k]) => /\/systemtopics\/[^/]+\/eventsubscriptions\//.test(k))?.[1]
        : undefined;
      expect(sub.properties.deliveryWithResourceIdentity.identity.type).toBe("SystemAssigned");
      expect(sub.properties.deliveryWithResourceIdentity.destination.endpointType).toBe("ServiceBusQueue");
      const ref = find("/keyvalues/app~3adbpassword");
      expect(ref.properties.contentType).toContain("keyvaultref");
      expect(JSON.parse(ref.properties.value).uri).toBe("https://vault.vault.azure.net/secrets/db-password");

      let mark = arm.writes.length;
      yield* stack.deploy(program(first), { force: true });
      expect(arm.writes.slice(mark)).toEqual([]);

      mark = arm.writes.length;
      yield* stack.deploy(program({ attempts: 10, greeting: "Hi", localAuth: false, hookKey: "k2" }));
      const writes = arm.writes.slice(mark);
      expect(writes.filter((w) => w.startsWith("DELETE"))).toEqual([]);
      // Only the webhook's (unreturned) query string changed: still rewritten.
      expect(writes.some((w) => /\/topics\/[^/]+\/providers\/Microsoft\.EventGrid\/eventSubscriptions\//i.test(w))).toBe(true);
      const updatedSub = [...arm.resources.entries()].find(([k]) => /\/systemtopics\/[^/]+\/eventsubscriptions\//.test(k))?.[1];
      expect(updatedSub.properties.retryPolicy.maxDeliveryAttempts).toBe(10);
      expect(find("/keyvalues/app~3agreeting").properties.value).toBe("Hi");
      expect(find("microsoft.eventgrid/topics/").properties.disableLocalAuth).toBe(true);
      expect(writes.filter((w) => w.includes("/roleAssignments/"))).toEqual([]);
      const store = find("/configurationstores/");
      expect(store.properties.disableLocalAuth).toBe(true);
      expect(store.properties.dataPlaneProxy.authenticationMode).toBe("Pass-through");

      yield* stack.destroy();
      expect([...arm.resources.keys()]).toEqual([]);
    }),
  { timeout: 120_000 },
);
