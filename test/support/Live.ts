/**
 * Shared harness for the live test files (see test/live/Platform.test.ts
 * for how to run them). Each file gets: `test`, which is skipped unless
 * ALCHEMY_AZURE_LIVE=1 and AZURE_SUBSCRIPTION_ID are set, and `lifecycle`:
 * deploy, then a forced redeploy that must send Azure zero writes, then
 * destroy, then check the resource group is gone.
 */
import { ResourceManagementClient } from "@azure/arm-resources";
import type { PipelinePolicy } from "@azure/core-rest-pipeline";
import { DefaultAzureCredential } from "@azure/identity";
import * as Test from "@alchemy.run/test/Bun";
import { expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { appendFileSync } from "node:fs";
import * as Azure from "../../src/index.ts";

export const enabled = process.env.ALCHEMY_AZURE_LIVE === "1" && !!process.env.AZURE_SUBSCRIPTION_ID;
export const subscriptionId = process.env.AZURE_SUBSCRIPTION_ID ?? "";
export const location = process.env.AZURE_LOCATION ?? "eastus2";
export const credential = new DefaultAzureCredential();
/** Non-GET requests Azure received, minus read-only POSTs (list keys/credentials/settings). */
export const writes: string[] = [];
export const recorder: PipelinePolicy = {
  name: "alchemyLiveWriteRecorder",
  sendRequest: (request, next) => {
    const path = new URL(request.url).pathname;
    const readOnlyPost = request.method === "POST" && /\/(list[a-z]*|register|sharedKeys)$/i.test(path);
    if (request.method !== "GET" && !readOnlyPost) {
      writes.push(`${request.method} ${path}`);
      // Debugging aid: ALCHEMY_LIVE_DUMP=<file> appends every write with its body.
      if (process.env.ALCHEMY_LIVE_DUMP) {
        appendFileSync(process.env.ALCHEMY_LIVE_DUMP, `${request.method} ${request.url}\n${request.body ?? ""}\n\n`);
      }
    }
    return next(request);
  },
};

export const providers = Azure.providers().pipe(
  Layer.provide(
    Azure.fromCredential(credential, {
      subscriptionId,
      location,
      additionalPolicies: [{ policy: recorder, position: "perCall" }],
    }),
  ),
);

export const { test } = Test.make({ providers });

export const resources = new ResourceManagementClient(credential, subscriptionId);
export const groupExists = (name: string) =>
  Effect.promise(() =>
    resources.resourceGroups.get(name).then(
      () => true,
      (e: { statusCode?: number }) => (e.statusCode === 404 ? false : Promise.reject(e)),
    ),
  );

/**
 * deploy → identical redeploy with zero writes → destroy → group gone.
 * `check` runs on the first deploy's outputs.
 */
export const lifecycle = (
  stack: {
    deploy: (p: any, options?: { force?: boolean }) => Effect.Effect<any, any, any>;
    destroy: () => Effect.Effect<any, any, any>;
  },
  program: Effect.Effect<{ resourceGroup: unknown }, any, any>,
  check: (out: any) => void = () => {},
) =>
  Effect.gen(function* () {
    yield* stack.destroy();
    const out = yield* stack.deploy(program);
    check(out);
    expect(yield* groupExists(out.resourceGroup)).toBe(true);

    // Forced redeploy: every provider re-runs reconcile, observes live Azure state and must
    // find nothing to change. Perpetual diffs (casing, defaults, normalization) show up here.
    writes.length = 0;
    yield* stack.deploy(program, { force: true });
    expect(writes).toEqual([]);

    yield* stack.destroy();
    expect(yield* groupExists(out.resourceGroup)).toBe(false);
  }).pipe(
    // Never leave billable resources behind: on any failure, destroy what was created.
    Effect.onError(() => stack.destroy().pipe(Effect.ignore)),
  );

