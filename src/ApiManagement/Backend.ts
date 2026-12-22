import type { BackendContract } from "@azure/arm-apimanagement";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, orUndefinedIfNotFound, physicalName } from "../Arm.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { ANY_ETAG, apiManagementClient, retryBusy } from "./Client.ts";
import { childReplace } from "./internal.ts";

export interface BackendProps {
  /** Resource group of the service. Changing it replaces the backend. */
  resourceGroup: string;
  /** Name of the API Management service. Changing it replaces the backend. */
  serviceName: string;
  /** Backend ID: letters, digits, `-` and `_`. Generated when omitted. Changing it replaces the backend. */
  name?: string;
  /** Runtime URL of the backend. */
  url: string;
  /** Protocol. @default "http" */
  protocol?: "http" | "soap";
  /** Title. */
  title?: string;
  /** Description. */
  description?: string;
  /** ARM ID or management URL of the Azure resource behind it (Function App, Logic App, ...). */
  resourceId?: string;
  /**
   * Headers and query parameters sent to the backend, e.g.
   * `{ header: { "x-functions-key": ["{{fn-key}}"] } }` with a named value.
   */
  credentials?: { header?: Record<string, string[]>; query?: Record<string, string[]> };
  /** TLS validation of the backend's certificate. @default both true */
  tls?: { validateCertificateChain?: boolean; validateCertificateName?: boolean };
}

export interface BackendAttributes {
  /** Backend ID: use it in policies, `<set-backend-service backend-id="..." />`. */
  name: string;
  /** Backend ID (alias of `name`). */
  backendName: string;
  /** ARM ID of the backend. */
  backendId: string;
  /** Resource group of the service. */
  resourceGroup: string;
  /** Name of the API Management service. */
  serviceName: string;
}

export interface Backend extends Resource<"Azure.ApiManagement.Backend", BackendProps, BackendAttributes, never, Providers> {}

/**
 * A backend in an API Management service: a named upstream that policies
 * route to with `<set-backend-service backend-id="..." />`.
 *
 * ### Creating a Backend
 * **Example:** Backend with a key header from a named value
 * ```typescript
 * const orders = yield* Azure.ApiManagement.Backend("orders-backend", {
 *   resourceGroup: apim.resourceGroup,
 *   serviceName: apim.serviceName,
 *   url: "https://orders.internal.contoso.com",
 *   credentials: { header: { "x-api-key": ["{{backend-key}}"] } },
 * });
 * ```
 *
 * @resource
 */
export const Backend = Resource<Backend>("Azure.ApiManagement.Backend");

const backendName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 80 });

const getBackend = (resourceGroup: string, service: string, name: string) =>
  Effect.flatMap(apiManagementClient, (client) =>
    orUndefinedIfNotFound(azure("backend.get", () => client.backend.get(resourceGroup, service, name))),
  );

const toAttrs = (resourceGroup: string, service: string, name: string, b: BackendContract): BackendAttributes => ({
  name,
  backendName: name,
  backendId: b.id!,
  resourceGroup,
  serviceName: service,
});

const sortedRecord = (r: Record<string, string[]> | undefined) =>
  Object.fromEntries(Object.entries(r ?? {}).sort(([a], [b]) => a.localeCompare(b)));

const view = (b: BackendContract) =>
  JSON.stringify([
    b.url ?? "",
    String(b.protocol ?? "").toLowerCase(),
    b.title ?? "",
    b.description ?? "",
    b.resourceId ?? "",
    sortedRecord(b.credentials?.header),
    sortedRecord(b.credentials?.query),
    b.tls?.validateCertificateChain ?? true,
    b.tls?.validateCertificateName ?? true,
  ]);

export const BackendProvider = () =>
  Provider.succeed(Backend, {
    stables: ["name", "backendName", "backendId", "resourceGroup", "serviceName"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined) return undefined;
      return childReplace(news, { name: output.name, resourceGroup: output.resourceGroup, serviceName: output.serviceName });
    }),

    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const service = output?.serviceName ?? olds.serviceName;
      const name = output?.name ?? (yield* backendName(id, olds.name));
      const observed = yield* getBackend(resourceGroup, service, name);
      return observed === undefined ? undefined : toAttrs(resourceGroup, service, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* apiManagementClient;
      const { resourceGroup, serviceName: service } = news;
      const name = news.name ?? output?.name ?? (yield* backendName(id, undefined));
      const desired: BackendContract = {
        url: news.url,
        protocol: news.protocol ?? "http",
        ...(news.title !== undefined ? { title: news.title } : {}),
        ...(news.description !== undefined ? { description: news.description } : {}),
        ...(news.resourceId !== undefined ? { resourceId: news.resourceId } : {}),
        ...(news.credentials
          ? { credentials: { header: news.credentials.header ?? {}, query: news.credentials.query ?? {} } }
          : {}),
        tls: {
          validateCertificateChain: news.tls?.validateCertificateChain ?? true,
          validateCertificateName: news.tls?.validateCertificateName ?? true,
        },
      };
      let observed = yield* getBackend(resourceGroup, service, name);
      if (observed === undefined || view(observed) !== view(desired)) {
        observed = yield* azure("backend.createOrUpdate", () =>
          client.backend.createOrUpdate(resourceGroup, service, name, desired),
        ).pipe(retryBusy);
      }
      return toAttrs(resourceGroup, service, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* apiManagementClient;
      yield* ignoreNotFound(
        azure("backend.delete", () => client.backend.delete(output.resourceGroup, output.serviceName, output.name, ANY_ETAG)),
      ).pipe(retryBusy);
    }),
  });
