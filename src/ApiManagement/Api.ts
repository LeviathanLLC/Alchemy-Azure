import type { ApiContract, OperationContract } from "@azure/arm-apimanagement";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, orUndefinedIfNotFound, physicalName } from "../Arm.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { ANY_ETAG, apiManagementClient, retryBusy } from "./Client.ts";
import { childReplace, sortedLower } from "./internal.ts";

export type ApiImportFormat =
  | "openapi"
  | "openapi+json"
  | "openapi-link"
  | "openapi+json-link"
  | "swagger-json"
  | "swagger-link-json"
  | "wadl-xml"
  | "wadl-link-json"
  | "wsdl"
  | "wsdl-link"
  | "graphql-link";

export interface ApiOperation {
  /** Operation ID (letters, digits, `-`, `_`). */
  name: string;
  /** HTTP method, e.g. `"GET"`. */
  method: string;
  /** URL template relative to the API path, e.g. `"/orders/{id}"`. Template parameters are declared as strings. */
  urlTemplate: string;
  /** Display name. @default the operation name */
  displayName?: string;
  /** Description. */
  description?: string;
}

export interface ApiProps {
  /** Resource group of the service. Changing it replaces the API. */
  resourceGroup: string;
  /** Name of the API Management service. Changing it replaces the API. */
  serviceName: string;
  /** API ID: 1-80 letters, digits and `-`. Generated when omitted. Changing it replaces the API. */
  name?: string;
  /** Path under the gateway URL, e.g. `"orders"` for `https://<service>.azure-api.net/orders`. */
  path: string;
  /** Display name. Omitted: the imported definition's title, else the API ID. */
  displayName?: string;
  /** Description. Omitted: left as the import set it. */
  description?: string;
  /** Backend URL requests are forwarded to. Omitted: left as the import set it. */
  serviceUrl?: string;
  /** Accepted protocols. @default ["https"] */
  protocols?: Array<"http" | "https" | "ws" | "wss">;
  /** Require a subscription key. @default true */
  subscriptionRequired?: boolean;
  /** API type. Changing it replaces the API. @default "http" */
  apiType?: "http" | "soap" | "websocket" | "graphql";
  /** Names of the subscription key header and query parameter. */
  subscriptionKeyParameterNames?: { header?: string; query?: string };
  /**
   * Import operations from a definition: inline content (`openapi`,
   * `openapi+json`, `swagger-json`, `wsdl`, ...) or a link (`*-link`). A
   * change re-imports it. API Management doesn't return the definition, so
   * a change is detected from the props, not from Azure.
   */
  import?: { format: ApiImportFormat; value: string };
  /**
   * The API's operations, declared inline. When set they are exactly this
   * list: others (including imported ones) are deleted. Use either `import`
   * or `operations`.
   */
  operations?: ApiOperation[];
}

export interface ApiAttributes {
  /** API ID. */
  name: string;
  /** API ID (alias of `name`): use it in `Product.apiIds` and `Policy.apiId`. */
  apiName: string;
  /** ARM ID of the API. */
  apiResourceId: string;
  /** Path under the gateway URL. */
  path: string;
  /** Resource group of the service. */
  resourceGroup: string;
  /** Name of the API Management service. */
  serviceName: string;
}

export interface Api extends Resource<"Azure.ApiManagement.Api", ApiProps, ApiAttributes, never, Providers> {}

/**
 * An API in an API Management service, imported from an OpenAPI (or WSDL,
 * WADL, GraphQL) definition or declared with inline operations.
 *
 * ### Creating an API
 * **Example:** API imported from an inline OpenAPI document
 * ```typescript
 * const orders = yield* Azure.ApiManagement.Api("orders", {
 *   resourceGroup: apim.resourceGroup,
 *   serviceName: apim.serviceName,
 *   path: "orders",
 *   serviceUrl: "https://orders.internal.contoso.com",
 *   import: { format: "openapi+json", value: JSON.stringify(openApiDocument) },
 * });
 * ```
 *
 * @resource
 */
export const Api = Resource<Api>("Azure.ApiManagement.Api");

const apiName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 80 });

const getApi = (resourceGroup: string, service: string, name: string) =>
  Effect.flatMap(apiManagementClient, (client) =>
    orUndefinedIfNotFound(azure("api.get", () => client.api.get(resourceGroup, service, name))),
  );

const toAttrs = (resourceGroup: string, service: string, name: string, api: ApiContract): ApiAttributes => ({
  name,
  apiName: name,
  apiResourceId: api.id!,
  path: api.path ?? "",
  resourceGroup,
  serviceName: service,
});

/** `{id}` in a URL template must be declared as a template parameter. */
const templateParameters = (urlTemplate: string) =>
  [...urlTemplate.matchAll(/\{([^}]+)\}/g)].map((m) => ({ name: m[1]!, type: "string", required: true }));

const operationView = (op: { method?: string; urlTemplate?: string; displayName?: string; description?: string }) =>
  JSON.stringify([
    String(op.method ?? "").toUpperCase(),
    op.urlTemplate ?? "",
    op.displayName ?? "",
    op.description ?? "",
  ]);

const syncOperations = (resourceGroup: string, service: string, name: string, operations: ApiOperation[]) =>
  Effect.gen(function* () {
    const client = yield* apiManagementClient;
    const observed = yield* azure("apiOperation.listByApi", async () => {
      const all: OperationContract[] = [];
      for await (const op of client.apiOperation.listByApi(resourceGroup, service, name)) all.push(op);
      return all;
    });
    const byName = new Map(observed.map((op) => [String(op.name).toLowerCase(), op]));
    for (const op of operations) {
      const desired = {
        method: op.method.toUpperCase(),
        urlTemplate: op.urlTemplate,
        displayName: op.displayName ?? op.name,
        description: op.description ?? "",
      };
      const current = byName.get(op.name.toLowerCase());
      if (current !== undefined && operationView(current) === operationView(desired)) continue;
      yield* azure("apiOperation.createOrUpdate", () =>
        client.apiOperation.createOrUpdate(resourceGroup, service, name, op.name, {
          ...desired,
          templateParameters: templateParameters(op.urlTemplate),
        }),
      ).pipe(retryBusy);
    }
    const wanted = new Set(operations.map((op) => op.name.toLowerCase()));
    for (const op of observed) {
      if (wanted.has(String(op.name).toLowerCase())) continue;
      yield* ignoreNotFound(
        azure("apiOperation.delete", () =>
          client.apiOperation.delete(resourceGroup, service, name, op.name!, ANY_ETAG),
        ),
      ).pipe(retryBusy);
    }
  });

export const ApiProvider = () =>
  Provider.succeed(Api, {
    stables: ["name", "apiName", "apiResourceId", "resourceGroup", "serviceName"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      if (output === undefined) return undefined;
      const replace = childReplace(news, {
        name: output.name,
        resourceGroup: output.resourceGroup,
        serviceName: output.serviceName,
      });
      if (replace) return replace;
      const apiType = (news as { apiType?: unknown }).apiType;
      if (isResolved(apiType) && (apiType ?? "http") !== (olds?.apiType ?? "http")) {
        return { action: "replace", deleteFirst: true } as const;
      }
      return undefined;
    }),

    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const service = output?.serviceName ?? olds.serviceName;
      const name = output?.name ?? (yield* apiName(id, olds.name));
      const observed = yield* getApi(resourceGroup, service, name);
      return observed === undefined ? undefined : toAttrs(resourceGroup, service, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, news, olds, output }) {
      const client = yield* apiManagementClient;
      const { resourceGroup, serviceName: service } = news;
      const name = news.name ?? output?.name ?? (yield* apiName(id, undefined));
      const protocols = news.protocols ?? ["https"];
      const subscriptionRequired = news.subscriptionRequired ?? true;
      const keyNames = news.subscriptionKeyParameterNames;

      let observed = yield* getApi(resourceGroup, service, name);
      const importChanged =
        news.import !== undefined &&
        (olds?.import === undefined ||
          olds.import.format !== news.import.format ||
          olds.import.value !== news.import.value);

      if (observed === undefined || importChanged) {
        observed = yield* azure("api.createOrUpdate", () =>
          client.api.beginCreateOrUpdateAndWait(resourceGroup, service, name, {
            path: news.path,
            protocols,
            subscriptionRequired,
            apiType: news.apiType ?? "http",
            ...(news.displayName !== undefined ? { displayName: news.displayName } : news.import ? {} : { displayName: name }),
            ...(news.description !== undefined ? { description: news.description } : {}),
            ...(news.serviceUrl !== undefined ? { serviceUrl: news.serviceUrl } : {}),
            ...(keyNames ? { subscriptionKeyParameterNames: keyNames } : {}),
            ...(news.import ? { format: news.import.format, value: news.import.value } : {}),
          }),
        ).pipe(retryBusy);
      }

      const current = observed!;
      const inSync =
        current.path === news.path &&
        sortedLower(current.protocols) === sortedLower(protocols) &&
        (current.subscriptionRequired ?? true) === subscriptionRequired &&
        (news.displayName === undefined || current.displayName === news.displayName) &&
        (news.description === undefined || (current.description ?? "") === news.description) &&
        (news.serviceUrl === undefined || (current.serviceUrl ?? "") === news.serviceUrl) &&
        (keyNames === undefined ||
          ((keyNames.header === undefined || current.subscriptionKeyParameterNames?.header === keyNames.header) &&
            (keyNames.query === undefined || current.subscriptionKeyParameterNames?.query === keyNames.query)));
      if (!inSync) {
        // PATCH keeps the operations (a PUT without a definition would not touch them either,
        // but PATCH says what is meant).
        yield* azure("api.update", () =>
          client.api.update(resourceGroup, service, name, ANY_ETAG, {
            path: news.path,
            protocols,
            subscriptionRequired,
            ...(news.displayName !== undefined ? { displayName: news.displayName } : {}),
            ...(news.description !== undefined ? { description: news.description } : {}),
            ...(news.serviceUrl !== undefined ? { serviceUrl: news.serviceUrl } : {}),
            ...(keyNames ? { subscriptionKeyParameterNames: keyNames } : {}),
          }),
        ).pipe(retryBusy);
        observed = (yield* getApi(resourceGroup, service, name)) ?? current;
      }

      if (news.operations !== undefined) yield* syncOperations(resourceGroup, service, name, news.operations);
      return toAttrs(resourceGroup, service, name, observed!);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* apiManagementClient;
      yield* ignoreNotFound(
        azure("api.delete", () =>
          client.api.beginDeleteAndWait(output.resourceGroup, output.serviceName, output.name, ANY_ETAG, {
            deleteRevisions: true,
          }),
        ),
      ).pipe(retryBusy);
    }),
  });
