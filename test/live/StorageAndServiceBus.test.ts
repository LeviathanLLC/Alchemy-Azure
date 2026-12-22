/**
 * Live: storage queues, tables, file shares and a lifecycle policy, and a
 * Standard Service Bus namespace with a topic and filtered subscriptions.
 * Costs cents: an empty Standard namespace bills by the hour.
 *
 *   AZURE_TOKEN_CREDENTIALS=AzureCliCredential ALCHEMY_AZURE_LIVE=1 \
 *   AZURE_SUBSCRIPTION_ID=... AZURE_LOCATION=eastus2 \
 *   bun test test/live/StorageAndServiceBus.test.ts --timeout 3600000
 */
import { expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Azure from "../../src/index.ts";
import { enabled, lifecycle, test } from "../support/Live.ts";

test.provider.skipIf(!enabled)(
  "messaging: storage queue, table, file share, lifecycle, service bus topic and subscriptions",
  (stack) =>
    lifecycle(
      stack,
      Effect.gen(function* () {
        const group = yield* Azure.Resources.ResourceGroup("rg");
        const resourceGroup = group.resourceGroupName;

        const account = yield* Azure.Storage.StorageAccount("data", { resourceGroup });
        const storageAccount = account.storageAccountName;
        const jobs = yield* Azure.Storage.Queue("jobs", { resourceGroup, storageAccount, metadata: { team: "core" } });
        const sessions = yield* Azure.Storage.Table("sessions", { resourceGroup, storageAccount });
        const media = yield* Azure.Storage.FileShare("media", {
          resourceGroup,
          storageAccount,
          quotaGiB: 10,
          accessTier: "Cool",
          metadata: { purpose: "test" },
        });
        const policy = yield* Azure.Storage.ManagementPolicy("lifecycle", {
          resourceGroup,
          storageAccount,
          rules: [
            {
              name: "age-out-logs",
              prefixMatch: ["logs/"],
              baseBlob: {
                tierToCool: { daysAfterModificationGreaterThan: 30 },
                delete: { daysAfterModificationGreaterThan: 365 },
              },
              snapshot: { delete: { daysAfterCreationGreaterThan: 90 } },
            },
            {
              name: "tagged-temp",
              blobIndexMatch: [{ name: "temp", op: "==", value: "true" }],
              baseBlob: { delete: { daysAfterModificationGreaterThan: 7 } },
            },
          ],
        });

        const bus = yield* Azure.ServiceBus.Namespace("bus", { resourceGroup });
        const orders = yield* Azure.ServiceBus.Topic("orders", {
          resourceGroup,
          namespace: bus.namespaceName,
          requiresDuplicateDetection: true,
          defaultMessageTimeToLive: "P7D",
        });
        const audit = yield* Azure.ServiceBus.Queue("audit", { resourceGroup, namespace: bus.namespaceName });
        const eu = yield* Azure.ServiceBus.Subscription("eu", {
          resourceGroup,
          namespace: bus.namespaceName,
          topic: orders.topicName,
          maxDeliveryCount: 5,
          deadLetteringOnMessageExpiration: true,
          forwardDeadLetteredMessagesTo: audit.queueName,
          rules: [
            { name: "region", sqlFilter: "region = 'eu' AND amount > 100", action: "SET routed = 'eu'" },
            { name: "vip", correlationFilter: { subject: "vip", properties: { tier: "gold" } } },
          ],
        });
        const all = yield* Azure.ServiceBus.Subscription("all", {
          resourceGroup,
          namespace: bus.namespaceName,
          topic: orders.topicName,
        });

        return {
          resourceGroup,
          queueId: jobs.queueId,
          table: sessions.tableName,
          quota: media.quotaGiB,
          tier: media.accessTier,
          policyRules: policy.ruleNames,
          euRules: eu.ruleNames,
          allRules: all.ruleNames,
        };
      }),
      (out) => {
        expect(out.queueId).toMatch(/\/queueServices\/default\/queues\//);
        expect(out.table).toMatch(/^[a-z][a-z0-9]+$/);
        expect(out.quota).toBe(10);
        expect(out.tier).toBe("Cool");
        expect([...out.policyRules].sort()).toEqual(["age-out-logs", "tagged-temp"]);
        expect(out.euRules).toEqual(["region", "vip"]);
        expect(out.allRules).toEqual(["$Default"]);
      },
    ),
  { timeout: 3_600_000 },
);
