import type { EventHandler, WebPubSubHubProperties } from "@azure/arm-webpubsub";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, orUndefinedIfNotFound, physicalName, sameName } from "../Arm.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { webPubSubClient } from "./Client.ts";
import { sortedList } from "./internal.ts";
import { retryBusy } from "./SignalR.ts";

export interface WebPubSubEventHandler {
  /** URL the service calls, e.g. `https://app.contoso.com/eventhandler/{event}`. Supports `{hub}` and `{event}`. */
  urlTemplate: string;
  /** User events sent to the handler: `*`, a name, or a comma-separated list. Omitted: none. */
  userEventPattern?: string;
  /** System events sent to the handler: `connect`, `connected`, `disconnected`. */
  systemEvents?: Array<"connect" | "connected" | "disconnected">;
  /** Authenticate calls with the service's managed identity, for this resource (app ID URI). */
  managedIdentityResource?: string;
}

export interface WebPubSubEventListener {
  /** Event Hub that receives the events. */
  eventHub: { fullyQualifiedNamespace: string; eventHubName: string };
  /** User events to send: `*`, a name, or a comma-separated list. Omitted: none. */
  userEventPattern?: string;
  /** System events to send: `connected`, `disconnected`. */
  systemEvents?: Array<"connected" | "disconnected">;
}

export interface WebPubSubHubProps {
  /** Resource group of the service. Changing it replaces the hub. */
  resourceGroup: string;
  /** Name of the Web PubSub service. Changing it replaces the hub. */
  webPubSub: string;
  /**
   * Hub name: letters, digits and `_`, starting with a letter; clients
   * connect to it by name. Generated when omitted. Changing it replaces the hub.
   */
  name?: string;
  /** Webhooks that receive client events, tried in order. @default [] */
  eventHandlers?: WebPubSubEventHandler[];
  /** Event Hubs that receive client events. @default [] */
  eventListeners?: WebPubSubEventListener[];
  /** Let clients connect without an access token. @default "Deny" */
  anonymousConnectPolicy?: "Deny" | "Allow";
  /** WebSocket keep-alive interval, 1-120 seconds. @default 20 */
  webSocketKeepAliveIntervalInSeconds?: number;
}

export interface WebPubSubHubAttributes {
  /** Name of the hub. */
  name: string;
  /** Name of the hub (alias of `name`). */
  hubName: string;
  /** ARM ID of the hub. */
  hubId: string;
  /** Resource group of the service. */
  resourceGroup: string;
  /** Name of the Web PubSub service. */
  webPubSub: string;
}

export interface WebPubSubHub extends Resource<
  "Azure.SignalR.WebPubSubHub",
  WebPubSubHubProps,
  WebPubSubHubAttributes,
  never,
  Providers
> {}

/**
 * A hub of a Web PubSub service (`Microsoft.SignalRService/webPubSub/hubs`):
 * the event handlers and listeners that receive its clients' events. Hubs
 * carry no tags, so an existing hub with the same name is adopted silently.
 *
 * ### Creating a Hub
 * **Example:** Hub whose events go to an app endpoint
 * ```typescript
 * yield* Azure.SignalR.WebPubSubHub("chat", {
 *   resourceGroup: group.resourceGroupName,
 *   webPubSub: pubsub.webPubSubName,
 *   name: "chat",
 *   eventHandlers: [
 *     { urlTemplate: "https://app.contoso.com/eventhandler/{event}", userEventPattern: "*", systemEvents: ["connected"] },
 *   ],
 * });
 * ```
 *
 * @resource
 */
export const WebPubSubHub = Resource<WebPubSubHub>("Azure.SignalR.WebPubSubHub");

const hubName = (id: string, name: string | undefined) =>
  name !== undefined
    ? Effect.succeed(name)
    : physicalName(id, undefined, { maxLength: 128 }).pipe(
        Effect.map((n) => {
          const clean = n.replace(/[^A-Za-z0-9_]/g, "_");
          return /^[A-Za-z]/.test(clean) ? clean : `h_${clean}`;
        }),
      );

const getHub = (resourceGroup: string, webPubSub: string, name: string) =>
  Effect.flatMap(webPubSubClient, (client) =>
    orUndefinedIfNotFound(azure("webPubSubHubs.get", () => client.webPubSubHubs.get(name, resourceGroup, webPubSub))),
  );

const toAttrs = (resourceGroup: string, webPubSub: string, name: string, id: string): WebPubSubHubAttributes => ({
  name,
  hubName: name,
  hubId: id,
  resourceGroup,
  webPubSub,
});

const desiredProperties = (news: WebPubSubHubProps): WebPubSubHubProperties => ({
  eventHandlers: (news.eventHandlers ?? []).map(
    (h): EventHandler => ({
      urlTemplate: h.urlTemplate,
      ...(h.userEventPattern !== undefined ? { userEventPattern: h.userEventPattern } : {}),
      ...(h.systemEvents?.length ? { systemEvents: h.systemEvents } : {}),
      ...(h.managedIdentityResource
        ? { auth: { type: "ManagedIdentity", managedIdentity: { resource: h.managedIdentityResource } } }
        : {}),
    }),
  ),
  eventListeners: (news.eventListeners ?? []).map((l) => ({
    filter: {
      type: "EventName" as const,
      ...(l.userEventPattern !== undefined ? { userEventPattern: l.userEventPattern } : {}),
      ...(l.systemEvents?.length ? { systemEvents: l.systemEvents } : {}),
    },
    endpoint: {
      type: "EventHub" as const,
      fullyQualifiedNamespace: l.eventHub.fullyQualifiedNamespace,
      eventHubName: l.eventHub.eventHubName,
    },
  })),
  anonymousConnectPolicy: news.anonymousConnectPolicy ?? "Deny",
  webSocketKeepAliveIntervalInSeconds: news.webSocketKeepAliveIntervalInSeconds ?? 20,
});

/** A comparable view: defaults filled in, event lists sorted, casing ignored. */
const view = (p: WebPubSubHubProperties | undefined) => ({
  handlers: (p?.eventHandlers ?? []).map((h) => ({
    url: h.urlTemplate,
    user: h.userEventPattern ?? "",
    system: sortedList(h.systemEvents?.map((e) => e.toLowerCase())),
    identity: h.auth?.type === "ManagedIdentity" ? (h.auth.managedIdentity?.resource ?? "") : "",
  })),
  listeners: (p?.eventListeners ?? []).map((l) => {
    const filter = l.filter as { userEventPattern?: string; systemEvents?: string[] };
    const endpoint = l.endpoint as { fullyQualifiedNamespace?: string; eventHubName?: string };
    return {
      user: filter.userEventPattern ?? "",
      system: sortedList(filter.systemEvents?.map((e) => e.toLowerCase())),
      namespace: (endpoint.fullyQualifiedNamespace ?? "").toLowerCase(),
      hub: endpoint.eventHubName ?? "",
    };
  }),
  anonymous: (p?.anonymousConnectPolicy ?? "Deny").toLowerCase(),
  keepAlive: p?.webSocketKeepAliveIntervalInSeconds ?? 20,
});

export const WebPubSubHubProvider = () =>
  Provider.succeed(WebPubSubHub, {
    stables: ["name", "hubName", "hubId", "resourceGroup", "webPubSub"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      const pinned = typeof n.name === "string";
      for (const [key, current] of [
        ["name", output.name],
        ["resourceGroup", output.resourceGroup],
        ["webPubSub", output.webPubSub],
      ] as const) {
        if (n[key] === undefined) continue;
        if (!isResolved(n[key]) || typeof n[key] !== "string" || !sameName(n[key] as string, current))
          return { action: "replace", deleteFirst: pinned } as const;
      }
      return undefined;
    }),

    // Untagged child of the service: deleted with it, nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const webPubSub = output?.webPubSub ?? olds.webPubSub;
      const name = output?.name ?? (yield* hubName(id, olds.name));
      const observed = yield* getHub(resourceGroup, webPubSub, name);
      return observed === undefined ? undefined : toAttrs(resourceGroup, webPubSub, name, observed.id!);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* webPubSubClient;
      const { resourceGroup, webPubSub } = news;
      const name = news.name ?? output?.name ?? (yield* hubName(id, undefined));
      const desired = desiredProperties(news);

      const observed = yield* getHub(resourceGroup, webPubSub, name);
      if (observed !== undefined && JSON.stringify(view(observed.properties)) === JSON.stringify(view(desired))) {
        return toAttrs(resourceGroup, webPubSub, name, observed.id!);
      }
      const hub = yield* azure("webPubSubHubs.createOrUpdate", () =>
        client.webPubSubHubs.beginCreateOrUpdateAndWait(name, resourceGroup, webPubSub, { properties: desired }),
      ).pipe(retryBusy);
      return toAttrs(resourceGroup, webPubSub, name, hub.id!);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* webPubSubClient;
      yield* ignoreNotFound(
        azure("webPubSubHubs.delete", () =>
          client.webPubSubHubs.beginDeleteAndWait(output.name, output.resourceGroup, output.webPubSub),
        ),
      ).pipe(retryBusy);
    }),
  });
