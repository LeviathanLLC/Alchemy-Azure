import type { PolicyContract } from "@azure/arm-apimanagement";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, orUndefinedIfNotFound } from "../Arm.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { ANY_ETAG, apiManagementClient, retryBusy } from "./Client.ts";
import { childReplace, normalizeXml } from "./internal.ts";

export interface PolicyProps {
  /** Resource group of the service. Changing it replaces the policy. */
  resourceGroup: string;
  /** Name of the API Management service. Changing it replaces the policy. */
  serviceName: string;
  /** API the policy applies to (`api.apiName`). Omitted: the service-wide (global) policy. Changing it replaces the policy. */
  apiId?: string;
  /** Policy document, `<policies><inbound>...</inbound>...</policies>`. */
  xml: string;
}

export interface PolicyAttributes {
  /** ARM ID of the policy. */
  policyId: string;
  /** Resource group of the service. */
  resourceGroup: string;
  /** Name of the API Management service. */
  serviceName: string;
  /** API the policy applies to; empty for the service-wide policy. */
  apiId: string;
}

export interface Policy extends Resource<"Azure.ApiManagement.Policy", PolicyProps, PolicyAttributes, never, Providers> {}

/**
 * The policy document of an API, or of the whole service when `apiId` is
 * omitted. There is one per scope, so an existing one is taken over;
 * deleting it restores the default (`<base />` everywhere).
 *
 * API Management reformats policy XML when it stores it. The document is
 * compared with whitespace and comments ignored; a difference that is only
 * Azure's formatting of an unchanged `xml` prop is not treated as drift.
 *
 * ### Creating a Policy
 * **Example:** Rate limit and a header on one API
 * ```typescript
 * yield* Azure.ApiManagement.Policy("orders-policy", {
 *   resourceGroup: apim.resourceGroup,
 *   serviceName: apim.serviceName,
 *   apiId: orders.apiName,
 *   xml: `<policies>
 *     <inbound><base /><rate-limit calls="100" renewal-period="60" /></inbound>
 *     <backend><base /></backend>
 *     <outbound><base /><set-header name="X-Served-By" exists-action="override"><value>apim</value></set-header></outbound>
 *     <on-error><base /></on-error>
 *   </policies>`,
 * });
 * ```
 *
 * @resource
 */
export const Policy = Resource<Policy>("Azure.ApiManagement.Policy");

const getPolicy = (resourceGroup: string, service: string, apiId: string | undefined) =>
  Effect.flatMap(apiManagementClient, (client) =>
    orUndefinedIfNotFound(
      azure("policy.get", (): Promise<PolicyContract> =>
        apiId
          ? client.apiPolicy.get(resourceGroup, service, apiId, "policy", { format: "rawxml" })
          : client.policy.get(resourceGroup, service, "policy", { format: "rawxml" }),
      ),
    ),
  );

const toAttrs = (resourceGroup: string, service: string, apiId: string | undefined, p: PolicyContract): PolicyAttributes => ({
  policyId: p.id!,
  resourceGroup,
  serviceName: service,
  apiId: apiId ?? "",
});

export const PolicyProvider = () =>
  Provider.succeed(Policy, {
    stables: ["policyId", "resourceGroup", "serviceName", "apiId"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined) return undefined;
      const replace = childReplace(news, { resourceGroup: output.resourceGroup, serviceName: output.serviceName });
      if (replace) return { action: "replace", deleteFirst: true } as const;
      const apiId = (news as { apiId?: unknown }).apiId;
      if (typeof apiId === "string" || apiId === undefined) {
        if ((apiId ?? "") !== output.apiId) return { action: "replace", deleteFirst: true } as const;
      }
      return undefined;
    }),

    list: listNone,

    read: Effect.fn(function* ({ olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const service = output?.serviceName ?? olds.serviceName;
      const apiId = output ? output.apiId || undefined : olds.apiId;
      const observed = yield* getPolicy(resourceGroup, service, apiId);
      return observed === undefined ? undefined : toAttrs(resourceGroup, service, apiId, observed);
    }),

    reconcile: Effect.fn(function* ({ news, olds }) {
      const client = yield* apiManagementClient;
      const { resourceGroup, serviceName: service, apiId } = news;
      const observed = yield* getPolicy(resourceGroup, service, apiId);
      const inSync =
        observed !== undefined &&
        (normalizeXml(observed.value) === normalizeXml(news.xml) || (olds !== undefined && olds.xml === news.xml));
      if (inSync) return toAttrs(resourceGroup, service, apiId, observed);
      const body: PolicyContract = { value: news.xml, format: "rawxml" };
      const written = yield* azure("policy.createOrUpdate", (): Promise<PolicyContract> =>
        apiId
          ? client.apiPolicy.createOrUpdate(resourceGroup, service, apiId, "policy", body)
          : client.policy.createOrUpdate(resourceGroup, service, "policy", body),
      ).pipe(retryBusy);
      return toAttrs(resourceGroup, service, apiId, written);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* apiManagementClient;
      const apiId = output.apiId || undefined;
      yield* ignoreNotFound(
        azure("policy.delete", () =>
          apiId
            ? client.apiPolicy.delete(output.resourceGroup, output.serviceName, apiId, "policy", ANY_ETAG)
            : client.policy.delete(output.resourceGroup, output.serviceName, "policy", ANY_ETAG),
        ),
      ).pipe(retryBusy);
    }),
  });
