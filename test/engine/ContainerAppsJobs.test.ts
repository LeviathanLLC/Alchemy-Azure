/**
 * Container Apps jobs (manual, scheduled, event-driven), Dapr components and
 * environment storage through the real Alchemy engine against the fake ARM:
 * create, an identical forced redeploy that writes nothing, an in-place
 * update, destroy.
 */
import * as Test from "@alchemy.run/test/Bun";
import { afterAll, expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Azure from "../../src/index.ts";
import { startFakeArm } from "../support/FakeArm.ts";

/** Secret values Azure keeps but never returns on GET, by lower-cased component path. */
const daprSecrets = new Map<string, Array<{ name: string; value?: string }>>();

const arm = startFakeArm({
  enrich: (path, body) => {
    const lower = path.toLowerCase();
    const props = body.properties;
    if (/microsoft\.app\/jobs\/[^/]+$/.test(lower)) {
      for (const s of props.configuration?.secrets ?? []) delete s.value;
      if (String(body.identity?.type ?? "").includes("SystemAssigned")) body.identity.principalId ??= crypto.randomUUID();
    } else if (/\/daprcomponents\/[^/]+$/.test(lower)) {
      daprSecrets.set(lower, (props.secrets ?? []).map((s: any) => ({ name: s.name, value: s.value })));
      for (const s of props.secrets ?? []) delete s.value;
    } else if (/\/managedenvironments\/[^/]+\/storages\/[^/]+$/.test(lower)) {
      delete props.azureFile?.accountKey;
    }
  },
  handle: ({ method, path }) => {
    if (method === "POST" && /\/daprcomponents\/[^/]+\/listsecrets$/i.test(path)) {
      return Response.json({ value: daprSecrets.get(path.toLowerCase().replace(/\/listsecrets$/, "")) ?? [] });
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

const program = (o: { cron: string; image: string; key: string; queueLength: string; scopes: string[] }) =>
  Effect.gen(function* () {
    const group = yield* Azure.Resources.ResourceGroup("rg");
    const resourceGroup = group.resourceGroupName;
    const env = yield* Azure.ContainerApps.ManagedEnvironment("env", { resourceGroup });
    const environmentId = env.environmentId;

    const manual = yield* Azure.ContainerApps.Job("manual", {
      resourceGroup,
      environmentId,
      trigger: { type: "Manual", parallelism: 2, replicaCompletionCount: 2 },
      identity: { systemAssigned: true },
      containers: [{ image: o.image, cpu: 0.25, memory: "0.5Gi", env: { MODE: "manual" } }],
    });
    const nightly = yield* Azure.ContainerApps.Job("nightly", {
      resourceGroup,
      environmentId,
      trigger: { type: "Schedule", cronExpression: o.cron },
      replicaTimeout: 600,
      containers: [{ image: o.image, cpu: 0.25, memory: "0.5Gi" }],
    });
    const worker = yield* Azure.ContainerApps.Job("worker", {
      resourceGroup,
      environmentId,
      secrets: { "queue-connection": Redacted.make(`conn-${o.key}`) },
      trigger: {
        type: "Event",
        maxExecutions: 5,
        rules: [
          {
            name: "jobs",
            type: "azure-queue",
            metadata: { queueName: "jobs", queueLength: o.queueLength, accountName: "acct" },
            auth: { connection: "queue-connection" },
          },
        ],
      },
      containers: [{ image: o.image, env: { CONN: { secretRef: "queue-connection" } } }],
    });
    const state = yield* Azure.ContainerApps.DaprComponent("statestore", {
      environmentId,
      name: "statestore",
      componentType: "state.azure.blobstorage",
      metadata: { accountName: "acct", containerName: "state", accountKey: { secretRef: "account-key" } },
      secrets: { "account-key": Redacted.make(o.key) },
      scopes: o.scopes,
    });
    const media = yield* Azure.ContainerApps.ManagedEnvironmentStorage("media", {
      environmentId,
      azureFile: { accountName: "acct", accountKey: Redacted.make(o.key), shareName: "media" },
    });
    return {
      manualId: manual.jobId,
      principalId: manual.principalId,
      nightly: nightly.name,
      trigger: worker.triggerType,
      workerId: worker.jobId,
      component: state.componentName,
      storage: media.storageName,
    };
  });

test.provider(
  "container apps jobs, dapr components and environment storage",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const v1 = { cron: "0 3 1 1 *", image: "mcr.microsoft.com/k8se/quickstart-jobs:latest", key: "k1", queueLength: "1", scopes: ["orders"] };
      const out = yield* stack.deploy(program(v1));
      expect(out.manualId).toMatch(/\/providers\/Microsoft\.App\/jobs\//);
      expect(out.principalId).toMatch(/^[0-9a-f-]{36}$/);
      expect(out.trigger).toBe("Event");
      expect(out.component).toBe("statestore");

      const find = (fragment: string) => [...arm.resources.entries()].find(([k]) => k.includes(fragment))?.[1];
      const worker = arm.resources.get(out.workerId.toLowerCase());
      expect(worker.properties.configuration.eventTriggerConfig.scale.rules[0].auth).toEqual([
        { triggerParameter: "connection", secretRef: "queue-connection" },
      ]);

      let mark = arm.writes.length;
      yield* stack.deploy(program(v1), { force: true });
      expect(arm.writes.slice(mark)).toEqual([]);

      // New schedule, image, secret values, scaler metadata and scopes: all in place.
      mark = arm.writes.length;
      const v2 = { cron: "0 4 1 1 *", image: "mcr.microsoft.com/k8se/quickstart-jobs:v2", key: "k2", queueLength: "5", scopes: ["orders", "billing"] };
      const updated = yield* stack.deploy(program(v2));
      const writes = arm.writes.slice(mark);
      expect(writes.filter((w) => w.startsWith("DELETE"))).toEqual([]);
      expect(updated.manualId).toBe(out.manualId);
      expect(writes.some((w) => /\/daprcomponents\/statestore$/i.test(w))).toBe(true);
      expect(writes.some((w) => /\/storages\//i.test(w))).toBe(true);
      expect(daprSecrets.get(find("/daprcomponents/statestore").id.toLowerCase())).toEqual([{ name: "account-key", value: "k2" }]);
      expect(find("/daprcomponents/statestore").properties.scopes).toEqual(["orders", "billing"]);

      mark = arm.writes.length;
      yield* stack.deploy(program(v2), { force: true });
      expect(arm.writes.slice(mark)).toEqual([]);

      yield* stack.destroy();
      expect([...arm.resources.keys()]).toEqual([]);
    }),
  { timeout: 120_000 },
);
