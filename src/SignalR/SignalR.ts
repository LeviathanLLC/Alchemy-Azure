import type { SignalRFeature, SignalRResource } from "@azure/arm-signalr";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import {
  azure,
  desiredTags,
  ensureRegistered,
  hasCode,
  ignoreNotFound,
  isOwned,
  orUndefinedIfNotFound,
  physicalName,
  resolveLocation,
  retryWhile,
  tagsDiffer,
  userTags,
} from "../Arm.ts";
import { armDiff } from "../internal/Diff.ts";
import { identityDiff } from "../internal/IdentityDiff.ts";
import { listOwned } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { signalRClient } from "./Client.ts";
import { SERVICE_NAME_RULES, type ServiceSku, hasSystemIdentity, sameText, skuBody, sortedList } from "./internal.ts";

export interface UpstreamTemplate {
  /** URL the service calls, e.g. `https://my-func.azurewebsites.net/runtime/webhooks/signalr?code=...`. Supports `{hub}`, `{category}` and `{event}`. */
  urlTemplate: string;
  /** Hubs this applies to: `*`, a name, or a comma-separated list. @default "*" */
  hubPattern?: string;
  /** Events this applies to. @default "*" */
  eventPattern?: string;
  /** Categories this applies to (`connections`, `messages`). @default "*" */
  categoryPattern?: string;
  /** Authenticate upstream calls with the service's managed identity, for this resource (app ID URI). */
  managedIdentityResource?: string;
}

export interface SignalRProps {
  /** Resource group to create the service in. Changing it replaces the service. */
  resourceGroup: string;
  /** Globally unique name: 3-63 letters, digits and `-`. Generated when omitted. Changing it replaces the service. */
  name?: string;
  /** Location of the service. Changing it replaces the service. @default the resource group's location */
  location?: string;
  /** Pricing tier. `Free_F1` is limited to one per subscription and region. @default "Free_F1" */
  sku?: ServiceSku;
  /** Units: 1 on Free; 1-100 on Standard and Premium. @default 1 */
  capacity?: number;
  /**
   * `Default` needs an app server hub; `Serverless` is for Azure Functions
   * and REST publishers (upstream callbacks); `Classic` is legacy.
   * @default "Default"
   */
  serviceMode?: "Default" | "Serverless" | "Classic";
  /** Resource log switches. Omitted ones are left as Azure has them. */
  features?: {
    enableConnectivityLogs?: boolean;
    enableMessagingLogs?: boolean;
    enableLiveTrace?: boolean;
  };
  /** Browser origins allowed to call the service. @default ["*"] */
  corsAllowedOrigins?: string[];
  /** Upstream callbacks for serverless mode. @default [] */
  upstream?: UpstreamTemplate[];
  /** Allow access from the public internet. @default "Enabled" */
  publicNetworkAccess?: "Enabled" | "Disabled";
  /** Reject access keys (connection strings): clients then need Entra ID. @default false */
  disableLocalAuth?: boolean;
  /** Reject Entra ID tokens. @default false */
  disableAadAuth?: boolean;
  /** Give the service a system-assigned identity, e.g. for upstream authentication. Not on Free. @default false */
  systemAssignedIdentity?: boolean;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface SignalRAttributes {
  /** Name of the service. */
  name: string;
  /** Name of the service (alias of `name`). */
  signalRName: string;
  /** ARM ID of the service: use it as a role-assignment scope. */
  signalRId: string;
  /** Host name, e.g. `my-signalr.service.signalr.net`. */
  hostName: string;
  /** Endpoint, e.g. `https://my-signalr.service.signalr.net`. */
  endpoint: string;
  /** Primary connection string (`Azure__SignalR__ConnectionString`); empty with `disableLocalAuth`. */
  primaryConnectionString: Redacted.Redacted<string>;
  /** Principal ID of the system-assigned identity, if enabled. */
  principalId: string | undefined;
  /** Resource group of the service. */
  resourceGroup: string;
  /** Location of the service. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface SignalR extends Resource<"Azure.SignalR.SignalR", SignalRProps, SignalRAttributes, never, Providers> {}

/**
 * An Azure SignalR Service (`Microsoft.SignalRService/signalR`): real-time
 * messaging to browsers and apps, for ASP.NET Core SignalR hubs or, in
 * serverless mode, Azure Functions.
 *
 * ### Creating a SignalR Service
 * **Example:** Serverless service calling back into a Function app
 * ```typescript
 * const realtime = yield* Azure.SignalR.SignalR("realtime", {
 *   resourceGroup: group.resourceGroupName,
 *   serviceMode: "Serverless",
 *   corsAllowedOrigins: ["https://app.contoso.com"],
 *   upstream: [{ urlTemplate: "https://my-func.azurewebsites.net/runtime/webhooks/signalr?code=..." }],
 * });
 * ```
 *
 * @resource
 */
export const SignalR = Resource<SignalR>("Azure.SignalR.SignalR");

const serviceName = (id: string, name: string | undefined) => physicalName(id, name, SERVICE_NAME_RULES);

const getService = (resourceGroup: string, name: string) =>
  Effect.flatMap(signalRClient, (client) =>
    orUndefinedIfNotFound(azure("signalR.get", () => client.signalR.get(resourceGroup, name))),
  );

const empty = Redacted.make("");

const connectionString = (resourceGroup: string, name: string, s: SignalRResource) =>
  s.disableLocalAuth
    ? Effect.succeed(empty)
    : Effect.flatMap(signalRClient, (client) =>
        azure("signalR.listKeys", () => client.signalR.listKeys(resourceGroup, name)).pipe(
          Effect.map((k) => Redacted.make(k.primaryConnectionString ?? "")),
          Effect.orElseSucceed(() => empty),
        ),
      );

const toAttrs = (
  resourceGroup: string,
  name: string,
  s: SignalRResource,
  primaryConnectionString: Redacted.Redacted<string>,
): SignalRAttributes => ({
  name,
  signalRName: name,
  signalRId: s.id!,
  hostName: s.hostName ?? `${name}.service.signalr.net`,
  endpoint: `https://${s.hostName ?? `${name}.service.signalr.net`}`,
  primaryConnectionString,
  principalId: s.identity?.principalId,
  resourceGroup,
  location: s.location ?? "",
  tags: userTags(s.tags),
});

const FEATURE_FLAGS = {
  enableConnectivityLogs: "EnableConnectivityLogs",
  enableMessagingLogs: "EnableMessagingLogs",
  enableLiveTrace: "EnableLiveTrace",
} as const;

/** Features to send: the observed ones, overridden by the desired ones. */
const desiredFeatures = (news: SignalRProps, observed: SignalRFeature[] | undefined): SignalRFeature[] => {
  const byFlag = new Map<string, SignalRFeature>();
  for (const f of observed ?? []) byFlag.set(f.flag.toLowerCase(), { flag: f.flag, value: f.value, properties: f.properties });
  byFlag.set("servicemode", { flag: "ServiceMode", value: news.serviceMode ?? "Default" });
  for (const [key, flag] of Object.entries(FEATURE_FLAGS)) {
    const value = news.features?.[key as keyof typeof FEATURE_FLAGS];
    if (value !== undefined) byFlag.set(flag.toLowerCase(), { flag, value: value ? "True" : "False" });
  }
  return [...byFlag.values()];
};

const featureValue = (features: SignalRFeature[] | undefined, flag: string) =>
  features?.find((f) => f.flag.toLowerCase() === flag.toLowerCase())?.value;

const upstreamView = (templates: ReadonlyArray<UpstreamTemplate> | undefined) =>
  (templates ?? [])
    .map((t) =>
      [t.urlTemplate, t.hubPattern ?? "*", t.eventPattern ?? "*", t.categoryPattern ?? "*", t.managedIdentityResource ?? ""].join(
        "|",
      ),
    )
    .join("\n");

const observedUpstream = (s: SignalRResource): UpstreamTemplate[] =>
  (s.upstream?.templates ?? []).map((t) => ({
    urlTemplate: t.urlTemplate,
    hubPattern: t.hubPattern,
    eventPattern: t.eventPattern,
    categoryPattern: t.categoryPattern,
    managedIdentityResource: t.auth?.type === "ManagedIdentity" ? t.auth.managedIdentity?.resource : undefined,
  }));

const inSync = (s: SignalRResource, news: SignalRProps, tags: Record<string, string>) =>
  s.sku?.name === (news.sku ?? "Free_F1") &&
  (s.sku?.capacity ?? 1) === (news.capacity ?? 1) &&
  sameText(featureValue(s.features, "ServiceMode") ?? "Default", news.serviceMode ?? "Default") &&
  Object.entries(FEATURE_FLAGS).every(([key, flag]) => {
    const value = news.features?.[key as keyof typeof FEATURE_FLAGS];
    return value === undefined || sameText(featureValue(s.features, flag), value ? "True" : "False");
  }) &&
  sortedList(s.cors?.allowedOrigins ?? ["*"]) === sortedList(news.corsAllowedOrigins ?? ["*"]) &&
  upstreamView(observedUpstream(s)) === upstreamView(news.upstream) &&
  sameText(s.publicNetworkAccess ?? "Enabled", news.publicNetworkAccess ?? "Enabled") &&
  (s.disableLocalAuth ?? false) === (news.disableLocalAuth ?? false) &&
  (s.disableAadAuth ?? false) === (news.disableAadAuth ?? false) &&
  hasSystemIdentity(s) === (news.systemAssignedIdentity ?? false) &&
  !tagsDiffer(s.tags, tags);

/** The service rejects writes while an earlier one is still being applied. */
export const retryBusy = retryWhile(hasCode("Conflict", "AnotherOperationInProgress", "OperationNotAllowed"), {
  times: 20,
  spacing: "10 seconds",
});

const STABLES: Array<keyof SignalRAttributes> = ["name", "signalRName", "signalRId", "hostName", "endpoint", "resourceGroup", "location"];

export const SignalRProvider = () =>
  Provider.succeed(SignalR, {
    stables: STABLES,

    diff: Effect.fn(function* ({ news, olds, output }) {
      const replace = armDiff(news, output, olds);
      return replace ?? (output === undefined ? undefined : identityDiff(news, olds, STABLES));
    }),

    list: () =>
      listOwned("Microsoft.SignalRService/SignalR", (r) =>
        Effect.gen(function* () {
          const s = yield* getService(r.resourceGroup, r.name);
          return s && toAttrs(r.resourceGroup, r.name, s, yield* connectionString(r.resourceGroup, r.name, s));
        }),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* serviceName(id, olds.name));
      const observed = yield* getService(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed, yield* connectionString(resourceGroup, name, observed));
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.SignalRService");
      const client = yield* signalRClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* serviceName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);

      let observed = yield* getService(resourceGroup, name);
      if (observed === undefined || !inSync(observed, news, tags)) {
        const location =
          observed?.location ?? (yield* resolveLocation(resourceGroup, news.location, output?.location));
        const body: SignalRResource = {
          location,
          tags,
          kind: "SignalR",
          sku: skuBody(news.sku ?? "Free_F1", news.capacity ?? 1),
          features: desiredFeatures(news, observed?.features),
          cors: { allowedOrigins: news.corsAllowedOrigins ?? ["*"] },
          upstream: {
            templates: (news.upstream ?? []).map((t) => ({
              urlTemplate: t.urlTemplate,
              hubPattern: t.hubPattern,
              eventPattern: t.eventPattern,
              categoryPattern: t.categoryPattern,
              ...(t.managedIdentityResource
                ? { auth: { type: "ManagedIdentity", managedIdentity: { resource: t.managedIdentityResource } } }
                : {}),
            })),
          },
          publicNetworkAccess: news.publicNetworkAccess ?? "Enabled",
          disableLocalAuth: news.disableLocalAuth ?? false,
          disableAadAuth: news.disableAadAuth ?? false,
          identity: { type: news.systemAssignedIdentity ? "SystemAssigned" : "None" },
        };
        observed = yield* azure("signalR.createOrUpdate", () =>
          client.signalR.beginCreateOrUpdateAndWait(resourceGroup, name, body),
        ).pipe(retryBusy);
      }
      return toAttrs(resourceGroup, name, observed, yield* connectionString(resourceGroup, name, observed));
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* signalRClient;
      yield* ignoreNotFound(
        azure("signalR.delete", () => client.signalR.beginDeleteAndWait(output.resourceGroup, output.name)),
      ).pipe(retryBusy);
    }),
  });
