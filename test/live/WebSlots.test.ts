/**
 * Live: a web app on an S1 plan (the cheapest tier with slots) with a
 * staging deployment slot and slot-sticky settings. Run as described in
 * test/live/Platform.test.ts:
 *
 *   bun test test/live/WebSlots.test.ts --timeout 3600000
 *
 * Custom host names, managed certificates and TLS bindings are covered only
 * offline (test/engine/WebSlots.test.ts): binding a host name needs a domain
 * whose public DNS points at the app, and our test DNS zones are not
 * delegated.
 */
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { expect } from "bun:test";
import * as Azure from "../../src/index.ts";
import { enabled, lifecycle, test } from "../support/Live.ts";

test.provider.skipIf(!enabled)(
  "web slots: S1 plan, web app with sticky settings, staging slot",
  (stack) =>
    lifecycle(
      stack,
      Effect.gen(function* () {
        const group = yield* Azure.Resources.ResourceGroup("rg");
        const resourceGroup = group.resourceGroupName;
        const plan = yield* Azure.Web.AppServicePlan("plan", { resourceGroup, sku: "S1" });
        const app = yield* Azure.Web.WebApp("site", {
          resourceGroup,
          serverFarmId: plan.appServicePlanId,
          linuxFxVersion: "NODE|22-lts",
          appSettings: { STAGE: "production", SHARED: "1" },
          slotSettingNames: ["STAGE"],
        });
        const slot = yield* Azure.Web.DeploymentSlot("staging", {
          resourceGroup,
          webAppName: app.name,
          name: "staging",
          linuxFxVersion: "NODE|22-lts",
          appCommandLine: "node server.js",
          healthCheckPath: "/healthz",
          appSettings: { STAGE: "staging", SHARED: "1", TOKEN: Redacted.make("not-a-real-secret") },
          identity: { systemAssigned: true },
        });
        return {
          resourceGroup,
          appUrl: app.url,
          slotUrl: slot.url,
          slotHost: slot.defaultHostName,
          slotPrincipal: slot.principalId,
          slotId: slot.slotId,
        };
      }),
      (out) => {
        expect(out.slotUrl).toMatch(/^https:\/\/.+-staging\..*azurewebsites\.net$/);
        expect(out.slotPrincipal).toBeString();
        expect(out.slotId).toMatch(/\/slots\/staging$/);
      },
    ),
  { timeout: 1_800_000 },
);
