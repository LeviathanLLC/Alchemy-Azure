/**
 * Live: Container Apps jobs (manual, scheduled once a year, event-driven),
 * a Dapr state store component and an Azure Files share registered with the
 * environment. No execution is started; a Consumption environment costs
 * nothing idle.
 *
 *   AZURE_TOKEN_CREDENTIALS=AzureCliCredential ALCHEMY_AZURE_LIVE=1 \
 *   AZURE_SUBSCRIPTION_ID=... AZURE_LOCATION=eastus2 \
 *   bun test test/live/ContainerAppsJobs.test.ts --timeout 3600000
 */
import { expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { randomBytes } from "node:crypto";
import * as Azure from "../../src/index.ts";
import { enabled, lifecycle, test } from "../support/Live.ts";

// Placeholders: Azure doesn't check them when the component or job is written.
// Generated once, so the redeploy sees the same values.
const fakeKey = randomBytes(32).toString("base64");
const fakeConnection = `DefaultEndpointsProtocol=https;AccountName=none;AccountKey=${fakeKey};EndpointSuffix=core.windows.net`;

test.provider.skipIf(!enabled)("jobs: container apps jobs, dapr component, environment storage", (stack) =>
  lifecycle(
    stack,
    Effect.gen(function* () {
      const group = yield* Azure.Resources.ResourceGroup("rg");
      const resourceGroup = group.resourceGroupName;
      const env = yield* Azure.ContainerApps.ManagedEnvironment("env", { resourceGroup });
      const environmentId = env.environmentId;
      const image = "mcr.microsoft.com/k8se/quickstart-jobs:latest";

      const account = yield* Azure.Storage.StorageAccount("files", { resourceGroup });
      const share = yield* Azure.Storage.FileShare("media", {
        resourceGroup,
        storageAccount: account.storageAccountName,
        quotaGiB: 1,
      });

      const manual = yield* Azure.ContainerApps.Job("manual", {
        resourceGroup,
        environmentId,
        trigger: { type: "Manual", parallelism: 2, replicaCompletionCount: 2 },
        identity: { systemAssigned: true },
        containers: [{ image, cpu: 0.25, memory: "0.5Gi", env: { MODE: "manual" } }],
      });
      // Once a year (1 January 03:00 UTC): never fires during the test.
      const yearly = yield* Azure.ContainerApps.Job("yearly", {
        resourceGroup,
        environmentId,
        trigger: { type: "Schedule", cronExpression: "0 3 1 1 *" },
        replicaTimeout: 600,
        containers: [{ image, cpu: 0.25, memory: "0.5Gi" }],
      });
      const worker = yield* Azure.ContainerApps.Job("worker", {
        resourceGroup,
        environmentId,
        secrets: { "queue-connection": Redacted.make(fakeConnection) },
        trigger: {
          type: "Event",
          maxExecutions: 1,
          rules: [
            {
              name: "jobs",
              type: "azure-queue",
              metadata: { queueName: "jobs", queueLength: "1", accountName: "none" },
              auth: { connection: "queue-connection" },
            },
          ],
        },
        containers: [{ image, cpu: 0.25, memory: "0.5Gi", env: { CONN: { secretRef: "queue-connection" } } }],
      });
      const state = yield* Azure.ContainerApps.DaprComponent("statestore", {
        environmentId,
        name: "statestore",
        componentType: "state.azure.blobstorage",
        metadata: { accountName: "none", containerName: "state", accountKey: { secretRef: "account-key" } },
        secrets: { "account-key": Redacted.make(fakeKey) },
        scopes: ["orders"],
      });
      const media = yield* Azure.ContainerApps.ManagedEnvironmentStorage("media-mount", {
        environmentId,
        azureFile: { accountName: account.storageAccountName, accountKey: Redacted.make(fakeKey), shareName: share.shareName },
      });
      return {
        resourceGroup,
        principalId: manual.principalId,
        yearly: yearly.triggerType,
        worker: worker.triggerType,
        component: state.componentName,
        storage: media.storageName,
      };
    }),
    (out) => {
      expect(out.principalId).toMatch(/^[0-9a-f-]{36}$/);
      expect(out.yearly).toBe("Schedule");
      expect(out.worker).toBe("Event");
      expect(out.component).toBe("statestore");
    },
  ),
);
