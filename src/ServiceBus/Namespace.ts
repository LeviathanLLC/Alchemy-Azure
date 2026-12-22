import type { SBNamespace } from "@azure/arm-servicebus";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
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
import { serviceBusClient } from "../Clients.ts";
import { armDiff } from "../internal/Diff.ts";
import type { Providers } from "../Providers.ts";
import { listOwned } from "../internal/List.ts";

export interface NamespaceProps {
  /** Resource group to create the namespace in. Changing it replaces the namespace. */
  resourceGroup: string;
  /**
   * Globally unique name: 6-50 letters, digits and `-`, starting with a
   * letter. Generated when omitted. Changing it replaces the namespace.
   */
  name?: string;
  /**
   * Location of the namespace. Changing it replaces the namespace.
   * @default the resource group's location
   */
  location?: string;
  /**
   * Tier. `Basic` has queues only; topics need `Standard` or `Premium`.
   * @default "Standard"
   */
  sku?: "Basic" | "Standard" | "Premium";
  /** Messaging units, for `Premium` (1, 2, 4, 8 or 16). @default 1 */
  capacity?: number;
  /**
   * Disable SAS keys so only Microsoft Entra ID (RBAC) can authenticate.
   * @default false
   */
  disableLocalAuth?: boolean;
  /** Minimum TLS version. @default "1.2" */
  minimumTlsVersion?: "1.2" | "1.3";
  /** User tags. */
  tags?: Record<string, string>;
}

export interface NamespaceAttributes {
  /** Name of the namespace. */
  name: string;
  /** Name of the namespace (alias of `name`). */
  namespaceName: string;
  /** ARM ID of the namespace: use it as a role-assignment scope. */
  namespaceId: string;
  /** Endpoint, `https://<name>.servicebus.windows.net:443/`. */
  serviceBusEndpoint: string;
  /** Fully qualified namespace for SDK clients, `<name>.servicebus.windows.net`. */
  fullyQualifiedNamespace: string;
  /** Resource group of the namespace. */
  resourceGroup: string;
  /** Location of the namespace. */
  location: string;
  /** Tier. */
  sku: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface Namespace extends Resource<
  "Azure.ServiceBus.Namespace",
  NamespaceProps,
  NamespaceAttributes,
  never,
  Providers
> {}

/**
 * An Azure Service Bus namespace (`Microsoft.ServiceBus/namespaces`): the
 * container for queues and topics.
 *
 * ### Creating a Namespace
 * **Example:** Standard namespace, Entra ID only
 * ```typescript
 * const bus = yield* Azure.ServiceBus.Namespace("bus", {
 *   resourceGroup: group.resourceGroupName,
 *   disableLocalAuth: true,
 * });
 * const orders = yield* Azure.ServiceBus.Queue("orders", {
 *   resourceGroup: bus.resourceGroup,
 *   namespace: bus.namespaceName,
 * });
 * ```
 *
 * @resource
 */
export const Namespace = Resource<Namespace>("Azure.ServiceBus.Namespace");

const namespaceName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 50, suffixLength: 8 });

const getNamespace = (resourceGroup: string, name: string) =>
  Effect.flatMap(serviceBusClient, (client) =>
    orUndefinedIfNotFound(azure("namespaces.get", () => client.namespaces.get(resourceGroup, name))),
  );

const toAttrs = (resourceGroup: string, name: string, ns: SBNamespace): NamespaceAttributes => ({
  name,
  namespaceName: name,
  namespaceId: ns.id!,
  serviceBusEndpoint: ns.serviceBusEndpoint ?? `https://${name}.servicebus.windows.net:443/`,
  fullyQualifiedNamespace: `${name}.servicebus.windows.net`,
  resourceGroup,
  location: ns.location,
  sku: ns.sku?.name ?? "",
  tags: userTags(ns.tags),
});

export const NamespaceProvider = () =>
  Provider.succeed(Namespace, {
    stables: ["name", "namespaceName", "namespaceId", "serviceBusEndpoint", "fullyQualifiedNamespace", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds);
    }),

    list: () =>
      listOwned(
        "Microsoft.ServiceBus/namespaces",
        (r) =>
          getNamespace(r.resourceGroup, r.name).pipe(
            Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o)),
          )
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* namespaceName(id, olds.name));
      const observed = yield* getNamespace(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.ServiceBus");
      const client = yield* serviceBusClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* namespaceName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const sku = news.sku ?? "Standard";
      const capacity = sku === "Premium" ? (news.capacity ?? 1) : undefined;
      const disableLocalAuth = news.disableLocalAuth ?? false;
      const minimumTlsVersion = news.minimumTlsVersion ?? "1.2";

      const observed = yield* getNamespace(resourceGroup, name);
      const inSync =
        observed !== undefined &&
        observed.sku?.name === sku &&
        (capacity === undefined || observed.sku?.capacity === capacity) &&
        (observed.disableLocalAuth ?? false) === disableLocalAuth &&
        (observed.minimumTlsVersion ?? "1.2") === minimumTlsVersion &&
        !tagsDiffer(observed.tags, tags);
      if (inSync) return toAttrs(resourceGroup, name, observed);

      const location = yield* resolveLocation(resourceGroup, news.location, observed?.location ?? output?.location);
      const ns = yield* azure("namespaces.createOrUpdate", () =>
        client.namespaces.createOrUpdate(resourceGroup, name, {
          location,
          tags,
          sku: { name: sku, tier: sku, capacity },
          disableLocalAuth,
          minimumTlsVersion,
        }),
      );
      return toAttrs(resourceGroup, name, ns);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* serviceBusClient;
      yield* ignoreNotFound(
        azure("namespaces.delete", () => client.namespaces.delete(output.resourceGroup, output.name)),
      );
    }),
  });
