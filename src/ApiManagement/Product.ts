import type { ApiContract, ProductContract } from "@azure/arm-apimanagement";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, orUndefinedIfNotFound, physicalName } from "../Arm.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { ANY_ETAG, apiManagementClient, retryBusy } from "./Client.ts";
import { childReplace } from "./internal.ts";

export interface ProductProps {
  /** Resource group of the service. Changing it replaces the product. */
  resourceGroup: string;
  /** Name of the API Management service. Changing it replaces the product. */
  serviceName: string;
  /** Product ID: 1-80 letters, digits and `-`. Generated when omitted. Changing it replaces the product. */
  name?: string;
  /** Display name. @default the product ID */
  displayName?: string;
  /** Description. */
  description?: string;
  /** Terms of use shown when subscribing. */
  terms?: string;
  /** Require a subscription key to call the product's APIs. @default true */
  subscriptionRequired?: boolean;
  /** Subscriptions need an administrator's approval (needs `subscriptionRequired`). @default false */
  approvalRequired?: boolean;
  /** Maximum subscriptions per user (needs `subscriptionRequired`). Omitted: unlimited. */
  subscriptionsLimit?: number;
  /** Published products are visible to developers. @default "published" */
  state?: "published" | "notPublished";
  /** APIs in the product (`api.apiName`): exactly this list. Omitted: left as they are. */
  apiIds?: string[];
}

export interface ProductAttributes {
  /** Product ID. */
  name: string;
  /** Product ID (alias of `name`). */
  productName: string;
  /** ARM ID of the product. */
  productId: string;
  /** Resource group of the service. */
  resourceGroup: string;
  /** Name of the API Management service. */
  serviceName: string;
}

export interface Product extends Resource<"Azure.ApiManagement.Product", ProductProps, ProductAttributes, never, Providers> {}

/**
 * A product in an API Management service: a bundle of APIs that developers
 * subscribe to. Its APIs are managed inline with `apiIds`.
 *
 * ### Creating a Product
 * **Example:** Published product with one API
 * ```typescript
 * yield* Azure.ApiManagement.Product("partners", {
 *   resourceGroup: apim.resourceGroup,
 *   serviceName: apim.serviceName,
 *   displayName: "Partners",
 *   apiIds: [orders.apiName],
 * });
 * ```
 *
 * @resource
 */
export const Product = Resource<Product>("Azure.ApiManagement.Product");

const productName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 80 });

const getProduct = (resourceGroup: string, service: string, name: string) =>
  Effect.flatMap(apiManagementClient, (client) =>
    orUndefinedIfNotFound(azure("product.get", () => client.product.get(resourceGroup, service, name))),
  );

const toAttrs = (resourceGroup: string, service: string, name: string, p: ProductContract): ProductAttributes => ({
  name,
  productName: name,
  productId: p.id!,
  resourceGroup,
  serviceName: service,
});

const desiredProduct = (name: string, news: ProductProps): ProductContract => {
  const subscriptionRequired = news.subscriptionRequired ?? true;
  return {
    displayName: news.displayName ?? name,
    description: news.description ?? "",
    terms: news.terms ?? "",
    subscriptionRequired,
    state: news.state ?? "published",
    // Azure rejects these on products that need no subscription.
    ...(subscriptionRequired
      ? {
          approvalRequired: news.approvalRequired ?? false,
          ...(news.subscriptionsLimit !== undefined ? { subscriptionsLimit: news.subscriptionsLimit } : {}),
        }
      : {}),
  };
};

const view = (p: ProductContract) =>
  JSON.stringify([
    p.displayName ?? "",
    p.description ?? "",
    p.terms ?? "",
    p.subscriptionRequired ?? true,
    String(p.state ?? "").toLowerCase(),
    p.subscriptionRequired === false ? false : (p.approvalRequired ?? false),
    p.subscriptionRequired === false ? null : (p.subscriptionsLimit ?? null),
  ]);

export const ProductProvider = () =>
  Provider.succeed(Product, {
    stables: ["name", "productName", "productId", "resourceGroup", "serviceName"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined) return undefined;
      return childReplace(news, { name: output.name, resourceGroup: output.resourceGroup, serviceName: output.serviceName });
    }),

    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const service = output?.serviceName ?? olds.serviceName;
      const name = output?.name ?? (yield* productName(id, olds.name));
      const observed = yield* getProduct(resourceGroup, service, name);
      return observed === undefined ? undefined : toAttrs(resourceGroup, service, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* apiManagementClient;
      const { resourceGroup, serviceName: service } = news;
      const name = news.name ?? output?.name ?? (yield* productName(id, undefined));
      const desired = desiredProduct(name, news);
      // Subscriptions limit: compare only when set (Azure reports none as null).
      const comparable = (p: ProductContract) =>
        news.subscriptionsLimit === undefined ? view({ ...p, subscriptionsLimit: undefined }) : view(p);

      let observed = yield* getProduct(resourceGroup, service, name);
      if (observed === undefined || comparable(observed) !== comparable(desired)) {
        observed = yield* azure("product.createOrUpdate", () =>
          client.product.createOrUpdate(resourceGroup, service, name, desired),
        ).pipe(retryBusy);
      }

      if (news.apiIds !== undefined) {
        const linked = yield* azure("productApi.listByProduct", async () => {
          const all: ApiContract[] = [];
          for await (const api of client.productApi.listByProduct(resourceGroup, service, name)) all.push(api);
          return all;
        });
        const have = new Set(linked.map((a) => String(a.name).toLowerCase()));
        const want = new Set(news.apiIds.map((a) => a.toLowerCase()));
        for (const apiId of news.apiIds) {
          if (have.has(apiId.toLowerCase())) continue;
          yield* azure("productApi.createOrUpdate", () =>
            client.productApi.createOrUpdate(resourceGroup, service, name, apiId),
          ).pipe(retryBusy);
        }
        for (const api of linked) {
          if (want.has(String(api.name).toLowerCase())) continue;
          yield* ignoreNotFound(
            azure("productApi.delete", () => client.productApi.delete(resourceGroup, service, name, api.name!)),
          ).pipe(retryBusy);
        }
      }
      return toAttrs(resourceGroup, service, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* apiManagementClient;
      yield* ignoreNotFound(
        azure("product.delete", () =>
          client.product.delete(output.resourceGroup, output.serviceName, output.name, ANY_ETAG, {
            deleteSubscriptions: true,
          }),
        ),
      ).pipe(retryBusy);
    }),
  });
