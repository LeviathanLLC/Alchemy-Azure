import type { WebPubSubResource } from "@azure/arm-webpubsub";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import {
  azure,
  desiredTags,
  ensureRegistered,
  ignoreNotFound,
  isOwned,
  orUndefinedIfNotFound,
  physicalName,
  resolveLocation,
  tagsDiffer,
  userTags,
} from "../Arm.ts";
import { armDiff } from "../internal/Diff.ts";
import { identityDiff } from "../internal/IdentityDiff.ts";
import { listOwned } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { webPubSubClient } from "./Client.ts";
import { SERVICE_NAME_RULES, type ServiceSku, hasSystemIdentity, sameText, skuBody } from "./internal.ts";
import { retryBusy } from "./SignalR.ts";

export interface WebPubSubProps {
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
  /** Allow access from the public internet. @default "Enabled" */
  publicNetworkAccess?: "Enabled" | "Disabled";
  /** Reject access keys (connection strings): clients then need Entra ID. @default false */
  disableLocalAuth?: boolean;
  /** Reject Entra ID tokens. @default false */
  disableAadAuth?: boolean;
  /** Give the service a system-assigned identity, e.g. to authenticate to event handlers. Not on Free. @default false */
  systemAssignedIdentity?: boolean;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface WebPubSubAttributes {
  /** Name of the service. */
  name: string;
  /** Name of the service (alias of `name`). */
  webPubSubName: string;
  /** ARM ID of the service: use it as a role-assignment scope. */
  webPubSubId: string;
  /** Host name, e.g. `my-pubsub.webpubsub.azure.com`. */
  hostName: string;
  /** Endpoint, e.g. `https://my-pubsub.webpubsub.azure.com`. */
  endpoint: string;
  /** Primary connection string; empty with `disableLocalAuth`. */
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

export interface WebPubSub extends Resource<
  "Azure.SignalR.WebPubSub",
  WebPubSubProps,
  WebPubSubAttributes,
  never,
  Providers
> {}

/**
 * An Azure Web PubSub service (`Microsoft.SignalRService/webPubSub`):
 * real-time messaging over plain WebSockets. Configure hubs, and the event
 * handlers that call your app, with `Azure.SignalR.WebPubSubHub`.
 *
 * ### Creating a Web PubSub Service
 * **Example:** Free service with a chat hub
 * ```typescript
 * const pubsub = yield* Azure.SignalR.WebPubSub("pubsub", { resourceGroup: group.resourceGroupName });
 * yield* Azure.SignalR.WebPubSubHub("chat", {
 *   resourceGroup: group.resourceGroupName,
 *   webPubSub: pubsub.webPubSubName,
 *   name: "chat",
 *   eventHandlers: [{ urlTemplate: "https://app.contoso.com/eventhandler", systemEvents: ["connected"] }],
 * });
 * ```
 *
 * @resource
 */
export const WebPubSub = Resource<WebPubSub>("Azure.SignalR.WebPubSub");

const serviceName = (id: string, name: string | undefined) => physicalName(id, name, SERVICE_NAME_RULES);

const getService = (resourceGroup: string, name: string) =>
  Effect.flatMap(webPubSubClient, (client) =>
    orUndefinedIfNotFound(azure("webPubSub.get", () => client.webPubSub.get(resourceGroup, name))),
  );

const empty = Redacted.make("");

const connectionString = (resourceGroup: string, name: string, s: WebPubSubResource) =>
  s.disableLocalAuth
    ? Effect.succeed(empty)
    : Effect.flatMap(webPubSubClient, (client) =>
        azure("webPubSub.listKeys", () => client.webPubSub.listKeys(resourceGroup, name)).pipe(
          Effect.map((k) => Redacted.make(k.primaryConnectionString ?? "")),
          Effect.orElseSucceed(() => empty),
        ),
      );

const toAttrs = (
  resourceGroup: string,
  name: string,
  s: WebPubSubResource,
  primaryConnectionString: Redacted.Redacted<string>,
): WebPubSubAttributes => ({
  name,
  webPubSubName: name,
  webPubSubId: s.id!,
  hostName: s.hostName ?? `${name}.webpubsub.azure.com`,
  endpoint: `https://${s.hostName ?? `${name}.webpubsub.azure.com`}`,
  primaryConnectionString,
  principalId: s.identity?.principalId,
  resourceGroup,
  location: s.location ?? "",
  tags: userTags(s.tags),
});

const inSync = (s: WebPubSubResource, news: WebPubSubProps, tags: Record<string, string>) =>
  s.sku?.name === (news.sku ?? "Free_F1") &&
  (s.sku?.capacity ?? 1) === (news.capacity ?? 1) &&
  sameText(s.publicNetworkAccess ?? "Enabled", news.publicNetworkAccess ?? "Enabled") &&
  (s.disableLocalAuth ?? false) === (news.disableLocalAuth ?? false) &&
  (s.disableAadAuth ?? false) === (news.disableAadAuth ?? false) &&
  hasSystemIdentity(s) === (news.systemAssignedIdentity ?? false) &&
  !tagsDiffer(s.tags, tags);

const STABLES: Array<keyof WebPubSubAttributes> = [
  "name",
  "webPubSubName",
  "webPubSubId",
  "hostName",
  "endpoint",
  "resourceGroup",
  "location",
];

export const WebPubSubProvider = () =>
  Provider.succeed(WebPubSub, {
    stables: STABLES,

    diff: Effect.fn(function* ({ news, olds, output }) {
      const replace = armDiff(news, output, olds);
      return replace ?? (output === undefined ? undefined : identityDiff(news, olds, STABLES));
    }),

    list: () =>
      listOwned("Microsoft.SignalRService/WebPubSub", (r) =>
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
      const client = yield* webPubSubClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* serviceName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);

      let observed = yield* getService(resourceGroup, name);
      if (observed === undefined || !inSync(observed, news, tags)) {
        const location =
          observed?.location ?? (yield* resolveLocation(resourceGroup, news.location, output?.location));
        observed = yield* azure("webPubSub.createOrUpdate", () =>
          client.webPubSub.beginCreateOrUpdateAndWait(resourceGroup, name, {
            location,
            tags,
            kind: "WebPubSub",
            sku: skuBody(news.sku ?? "Free_F1", news.capacity ?? 1),
            publicNetworkAccess: news.publicNetworkAccess ?? "Enabled",
            disableLocalAuth: news.disableLocalAuth ?? false,
            disableAadAuth: news.disableAadAuth ?? false,
            identity: { type: news.systemAssignedIdentity ? "SystemAssigned" : "None" },
            // A PUT replaces the whole resource: keep what isn't managed here.
            ...(observed?.liveTraceConfiguration ? { liveTraceConfiguration: observed.liveTraceConfiguration } : {}),
            ...(observed?.networkACLs ? { networkACLs: observed.networkACLs } : {}),
            ...(observed?.tls ? { tls: observed.tls } : {}),
          }),
        ).pipe(retryBusy);
      }
      return toAttrs(resourceGroup, name, observed, yield* connectionString(resourceGroup, name, observed));
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* webPubSubClient;
      yield* ignoreNotFound(
        azure("webPubSub.delete", () => client.webPubSub.beginDeleteAndWait(output.resourceGroup, output.name)),
      ).pipe(retryBusy);
    }),
  });
