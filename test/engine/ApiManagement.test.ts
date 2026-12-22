/**
 * API Management: a service, an API imported from OpenAPI and one with
 * inline operations, policies, a product with API links, named values and a
 * backend, through the real Alchemy engine against the fake ARM server.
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
    if (/microsoft\.apimanagement\/service\/[^/]+$/i.test(path)) {
      const name = path.split("/").at(-1)!;
      body.properties.gatewayUrl = `https://${name}.azure-api.net`;
      body.properties.publicNetworkAccess ??= "Enabled";
    }
  },
  handle: ({ method, path }, resources) => {
    if (method === "POST" && /\/namedvalues\/[^/]+\/listvalue$/i.test(path)) {
      const stored = resources.get(path.toLowerCase().replace(/\/listvalue$/, ""));
      return Response.json({ value: stored?.properties?.value ?? "" });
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

const openApi = (title: string) =>
  JSON.stringify({
    openapi: "3.0.1",
    info: { title, version: "1.0" },
    servers: [{ url: "https://example.com" }],
    paths: { "/status": { get: { operationId: "getStatus", responses: { "200": { description: "OK" } } } } },
  });

const policy = (header: string) => `<policies>
  <inbound><base /><set-header name="X-Test" exists-action="override"><value>${header}</value></set-header></inbound>
  <backend><base /></backend>
  <outbound><base /></outbound>
  <on-error><base /></on-error>
</policies>`;

const program = (o: { title: string; header: string; secret: string; url: string; ops: number; apis: "both" | "one" }) =>
  Effect.gen(function* () {
    const group = yield* Azure.Resources.ResourceGroup("rg");
    const apim = yield* Azure.ApiManagement.Service("gateway", {
      resourceGroup: group.resourceGroupName,
      publisherEmail: "ops@example.com",
      publisherName: "Example",
    });
    const common = { resourceGroup: apim.resourceGroup, serviceName: apim.serviceName };
    const status = yield* Azure.ApiManagement.Api("status", {
      ...common,
      path: "status",
      import: { format: "openapi+json", value: openApi(o.title) },
    });
    const orders = yield* Azure.ApiManagement.Api("orders", {
      ...common,
      path: "orders",
      displayName: "Orders",
      serviceUrl: o.url,
      operations: [
        { name: "list-orders", method: "GET", urlTemplate: "/orders" },
        ...(o.ops > 1 ? [{ name: "get-order", method: "GET", urlTemplate: "/orders/{id}" }] : []),
      ],
    });
    yield* Azure.ApiManagement.Policy("status-policy", { ...common, apiId: status.apiName, xml: policy(o.header) });
    yield* Azure.ApiManagement.Policy("global-policy", {
      ...common,
      xml: "<policies><inbound /><backend><forward-request /></backend><outbound /><on-error /></policies>",
    });
    const product = yield* Azure.ApiManagement.Product("partners", {
      ...common,
      displayName: "Partners",
      apiIds: o.apis === "both" ? [status.apiName, orders.apiName] : [status.apiName],
    });
    const key = yield* Azure.ApiManagement.NamedValue("backend-key", { ...common, value: Redacted.make(o.secret) });
    yield* Azure.ApiManagement.NamedValue("region", { ...common, value: "eastus" });
    const backend = yield* Azure.ApiManagement.Backend("orders-backend", {
      ...common,
      url: o.url,
      credentials: { header: { "x-api-key": ["{{backend-key}}"] } },
    });
    return {
      gatewayUrl: apim.gatewayUrl,
      status: status.apiName,
      orders: orders.apiName,
      product: product.productName,
      key: key.displayName,
      backend: backend.backendName,
    };
  });

test.provider(
  "api management service, apis, policies, product, named values, backend",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const v1 = { title: "Status", header: "one", secret: "k1", url: "https://example.com/v1", ops: 1, apis: "both" as const };
      const out = yield* stack.deploy(program(v1));
      expect(out.gatewayUrl).toMatch(/^https:\/\/[^.]+\.azure-api\.net$/);
      const find = (fragment: string) => [...arm.resources.entries()].filter(([k]) => k.includes(fragment));
      expect(find(`/products/${out.product.toLowerCase()}/apis/`)).toHaveLength(2);
      expect(find("/operations/")).toHaveLength(1);

      let mark = arm.writes.length;
      yield* stack.deploy(program(v1), { force: true });
      expect(arm.writes.slice(mark)).toEqual([]);

      // Re-import, new policy, rotated secret, new URL, one more operation, one API fewer in the product.
      mark = arm.writes.length;
      const v2 = { title: "Status v2", header: "two", secret: "k2", url: "https://example.com/v2", ops: 2, apis: "one" as const };
      yield* stack.deploy(program(v2));
      const writes = arm.writes.slice(mark);
      expect(writes.filter((w) => w.startsWith("DELETE"))).toEqual([
        expect.stringMatching(new RegExp(`/products/[^/]+/apis/${out.orders}$`, "i")),
      ]);
      expect(find("/operations/")).toHaveLength(2);
      expect(find(`/products/${out.product.toLowerCase()}/apis/`)).toHaveLength(1);

      mark = arm.writes.length;
      yield* stack.deploy(program(v2), { force: true });
      expect(arm.writes.slice(mark)).toEqual([]);

      yield* stack.destroy();
      expect([...arm.resources.keys()]).toEqual([]);
    }),
  { timeout: 120_000 },
);
