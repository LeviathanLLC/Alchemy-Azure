/**
 * Web app deployment slots, slot-sticky settings, custom host names, App
 * Service managed certificates and their TLS bindings, through the real
 * Alchemy engine against the in-memory fake ARM.
 */
import * as Test from "@alchemy.run/test/Bun";
import * as Output from "alchemy/Output";
import { afterAll, expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Azure from "../../src/index.ts";
import { startFakeArm } from "../support/FakeArm.ts";

const arm = startFakeArm({
  enrich: (path, body) => {
    if (/microsoft\.web\/certificates\/[^/]+$/.test(path.toLowerCase())) {
      body.properties.thumbprint ??= "ab12cd34ef56ab12cd34ef56ab12cd34ef56ab12".toUpperCase();
      body.properties.expirationDate ??= "2027-06-01T00:00:00Z";
    }
  },
  handle: ({ method, path }, resources) => {
    // A site always has slot configuration names, empty until set.
    if (method === "GET" && path.toLowerCase().endsWith("/config/slotconfignames")) {
      return Response.json(resources.get(path.toLowerCase()) ?? { id: path, name: "slotConfigNames", properties: {} });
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

const program = (o: { stage: string; command: string; tlsOnSlot: boolean }) =>
  Effect.gen(function* () {
    const group = yield* Azure.Resources.ResourceGroup("rg");
    const resourceGroup = group.resourceGroupName;
    const plan = yield* Azure.Web.AppServicePlan("plan", { resourceGroup, sku: "S1" });
    const app = yield* Azure.Web.WebApp("site", {
      resourceGroup,
      serverFarmId: plan.appServicePlanId,
      linuxFxVersion: "NODE|22-lts",
      appSettings: { STAGE: "production", SHARED: "x" },
      slotSettingNames: ["STAGE"],
    });
    const slot = yield* Azure.Web.DeploymentSlot("staging", {
      resourceGroup,
      webAppName: app.name,
      name: "staging",
      linuxFxVersion: "NODE|22-lts",
      appCommandLine: o.command,
      appSettings: { STAGE: o.stage, SECRET: Redacted.make("s3cret") },
      identity: { systemAssigned: true },
    });
    const www = yield* Azure.Web.HostnameBinding("www", {
      resourceGroup,
      webAppName: app.name,
      hostName: "www.alchemy-test.example",
    });
    const cert = yield* Azure.Web.ManagedCertificate("www-cert", {
      resourceGroup,
      serverFarmId: plan.appServicePlanId,
      canonicalName: www.hostName,
    });
    const tls = yield* Azure.Web.CertificateBinding("www-tls", {
      resourceGroup,
      webAppName: app.name,
      hostName: www.hostName,
      thumbprint: cert.thumbprint,
    });
    // A slot host name that carries its certificate itself.
    const preview = yield* Azure.Web.HostnameBinding("preview", {
      resourceGroup,
      webAppName: app.name,
      slot: slot.name,
      hostName: "preview.alchemy-test.example",
      ...(o.tlsOnSlot ? { certificateThumbprint: cert.thumbprint } : {}),
    });
    return {
      resourceGroup,
      slotUrl: slot.url,
      slotPrincipal: slot.principalId,
      thumbprint: cert.thumbprint,
      tls: tls.sslState,
      preview: preview.sslState,
      certHost: Output.interpolate`${cert.canonicalName}`,
    };
  });

const initial = { stage: "staging", command: "node server.js", tlsOnSlot: false };

const find = (fragment: string) =>
  [...arm.resources.entries()].filter(([k]) => k.includes(fragment.toLowerCase())).map(([, v]) => v);

test.provider(
  "web: deployment slot, sticky settings, host names, managed certificate, TLS binding",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const out = yield* stack.deploy(program(initial));
      expect(out.slotUrl).toBe("https://staging.azurewebsites.net");
      expect(out.slotPrincipal).toBeString();
      expect(out.thumbprint).toBe("AB12CD34EF56AB12CD34EF56AB12CD34EF56AB12");
      expect(out.tls).toBe("SniEnabled");
      expect(out.preview).toBe("Disabled");
      expect(out.certHost).toBe("www.alchemy-test.example");
      expect(find("/config/slotconfignames")[0].properties.appSettingNames).toEqual(["STAGE"]);
      expect(find("/slots/staging/config/appsettings")[0].properties).toEqual({ STAGE: "staging", SECRET: "s3cret" });
      const binding = find("/hostnamebindings/www.alchemy-test.example")[0];
      expect(binding.properties).toMatchObject({ sslState: "SniEnabled", thumbprint: out.thumbprint });

      // Forced redeploy of unchanged inputs: no writes.
      let mark = arm.writes.length;
      yield* stack.deploy(program(initial), { force: true });
      expect(arm.writes.slice(mark)).toEqual([]);

      // In place: slot settings and command, TLS on the slot host name.
      mark = arm.writes.length;
      const next = yield* stack.deploy(program({ stage: "canary", command: "node next.js", tlsOnSlot: true }));
      const writes = arm.writes.slice(mark);
      expect(writes.filter((w) => w.startsWith("DELETE"))).toEqual([]);
      expect(next.preview).toBe("SniEnabled");
      expect(find("/slots/staging/config/appsettings")[0].properties.STAGE).toBe("canary");
      expect(find("/slots/staging/hostnamebindings/preview")[0].properties.thumbprint).toBe(out.thumbprint);
      // The www binding kept the TLS settings CertificateBinding manages.
      expect(find("/hostnamebindings/www.alchemy-test.example")[0].properties.sslState).toBe("SniEnabled");

      yield* stack.destroy();
      expect(arm.resources.size).toBe(0);
    }),
  { timeout: 120_000 },
);
