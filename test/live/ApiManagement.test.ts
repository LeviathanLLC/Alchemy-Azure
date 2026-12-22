/**
 * Live: a Consumption-tier API Management service (billed per call, so an
 * idle test costs nothing) with an API imported from inline OpenAPI, one
 * with inline operations, API and global policies, a product, named values
 * and a backend. The service is purged on destroy.
 *
 *   AZURE_TOKEN_CREDENTIALS=AzureCliCredential ALCHEMY_AZURE_LIVE=1 \
 *   AZURE_SUBSCRIPTION_ID=... AZURE_LOCATION=eastus2 \
 *   bun test test/live/ApiManagement.test.ts --timeout 3600000
 */
import { expect } from "bun:test";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { randomBytes } from "node:crypto";
import * as Azure from "../../src/index.ts";
import { enabled, lifecycle, test } from "../support/Live.ts";

// Generated once: a new value on each deploy would (correctly) rewrite the named value.
const backendKey = randomBytes(18).toString("base64url");

const openApi = JSON.stringify({
  openapi: "3.0.1",
  info: { title: "Status", version: "1.0" },
  servers: [{ url: "https://example.com" }],
  paths: {
    "/status": { get: { operationId: "getStatus", responses: { "200": { description: "OK" } } } },
    "/items/{id}": {
      get: {
        operationId: "getItem",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: { "200": { description: "OK" } },
      },
    },
  },
});

const globalPolicy = `<policies>
  <inbound><cors><allowed-origins><origin>*</origin></allowed-origins></cors></inbound>
  <backend><forward-request /></backend>
  <outbound />
  <on-error />
</policies>`;

const policy = `<policies>
  <inbound>
    <base />
    <set-header name="X-Served-By" exists-action="override"><value>alchemy</value></set-header>
  </inbound>
  <backend><base /></backend>
  <outbound><base /></outbound>
  <on-error><base /></on-error>
</policies>`;

test.provider.skipIf(!enabled)("apim: consumption service, apis, policies, product, named values, backend", (stack) =>
  lifecycle(
    stack,
    Effect.gen(function* () {
      const group = yield* Azure.Resources.ResourceGroup("rg");
      const apim = yield* Azure.ApiManagement.Service("gateway", {
        resourceGroup: group.resourceGroupName,
        publisherEmail: "ops@example.com",
        publisherName: "Alchemy Test",
      });
      const common = { resourceGroup: apim.resourceGroup, serviceName: apim.serviceName };
      const status = yield* Azure.ApiManagement.Api("status", {
        ...common,
        path: "status",
        import: { format: "openapi+json", value: openApi },
      });
      const orders = yield* Azure.ApiManagement.Api("orders", {
        ...common,
        path: "orders",
        displayName: "Orders",
        serviceUrl: "https://example.com/orders",
        subscriptionRequired: false,
        operations: [
          { name: "list-orders", method: "GET", urlTemplate: "/" },
          { name: "get-order", method: "GET", urlTemplate: "/{id}", displayName: "Get order" },
        ],
      });
      yield* Azure.ApiManagement.Policy("status-policy", { ...common, apiId: status.apiName, xml: policy });
      yield* Azure.ApiManagement.Policy("global-policy", { ...common, xml: globalPolicy });
      const product = yield* Azure.ApiManagement.Product("partners", {
        ...common,
        displayName: "Partners",
        description: "Partner APIs",
        apiIds: [status.apiName, orders.apiName],
      });
      const key = yield* Azure.ApiManagement.NamedValue("backend-key", { ...common, value: Redacted.make(backendKey) });
      yield* Azure.ApiManagement.NamedValue("region", { ...common, value: "eastus2", tags: ["test"] });
      const backend = yield* Azure.ApiManagement.Backend("orders-backend", {
        ...common,
        url: "https://example.com/orders",
        title: "Orders",
        // Interpolating the named value's display name orders the backend after it.
        credentials: { header: { "x-api-key": [Output.interpolate`{{${key.displayName}}}`] } },
      });
      return {
        resourceGroup: group.resourceGroupName,
        gatewayUrl: apim.gatewayUrl,
        sku: apim.sku,
        status: status.apiName,
        product: product.productName,
        key: key.displayName,
        backend: backend.backendName,
      };
    }),
    (out) => {
      expect(out.gatewayUrl).toMatch(/^https:\/\/[^.]+\.azure-api\.net$/);
      expect(out.sku).toBe("Consumption");
    },
  ),
);
