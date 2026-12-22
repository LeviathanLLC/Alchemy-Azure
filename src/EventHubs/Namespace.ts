import type { EHNamespace } from "@azure/arm-eventhub";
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
import { armDiff } from "../internal/Diff.ts";
import type { Providers } from "../Providers.ts";
import { eventHubClient } from "./Client.ts";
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
   * Tier. `Basic` allows one consumer group per event hub and no Kafka;
   * `Premium` gives dedicated processing units.
   * @default "Standard"
   */
  sku?: "Basic" | "Standard" | "Premium";
  /**
   * Throughput units (Basic/Standard, 1-40) or processing units (Premium).
   * @default 1
   */
  capacity?: number;
  /**
   * Scale throughput units up automatically (Standard only), up to
   * `maximumThroughputUnits`.
   * @default false
   */
  isAutoInflateEnabled?: boolean;
  /** Upper bound for auto-inflate, 1-40. Required when `isAutoInflateEnabled` is set. */
  maximumThroughputUnits?: number;
  /**
   * Disable SAS keys so only Microsoft Entra ID (RBAC) can authenticate.
   * @default false
   */
  disableLocalAuth?: boolean;
  /** Minimum TLS version. @default "1.2" */
  minimumTlsVersion?: "1.2" | "1.3";
  /**
   * Spread the namespace across availability zones. Changing it replaces
   * the namespace.
   * @default false
   */
  zoneRedundant?: boolean;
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
  /** Whether the namespace speaks the Kafka protocol (Standard and up). */
  kafkaEnabled: boolean;
  /** User tags. */
  tags: Record<string, string>;
}

export interface Namespace extends Resource<
  "Azure.EventHubs.Namespace",
  NamespaceProps,
  NamespaceAttributes,
  never,
  Providers
> {}

/**
 * An Azure Event Hubs namespace (`Microsoft.EventHub/namespaces`): the
 * container for event hubs, with its own throughput and Kafka endpoint.
 *
 * ### Creating a Namespace
 * **Example:** Standard namespace, Entra ID only
 * ```typescript
 * const hubs = yield* Azure.EventHubs.Namespace("events", {
 *   resourceGroup: group.resourceGroupName,
 *   disableLocalAuth: true,
 * });
 * const clicks = yield* Azure.EventHubs.EventHub("clicks", {
 *   resourceGroup: hubs.resourceGroup,
 *   namespace: hubs.namespaceName,
 *   partitionCount: 4,
 * });
 * ```
 *
 * **Example:** Auto-inflate throughput units
 * ```typescript
 * const hubs = yield* Azure.EventHubs.Namespace("events", {
 *   resourceGroup: group.resourceGroupName,
 *   capacity: 2,
 *   isAutoInflateEnabled: true,
 *   maximumThroughputUnits: 10,
 * });
 * ```
 *
 * ### Granting Access
 * **Example:** Let a managed identity send events
 * ```typescript
 * yield* Azure.Authorization.RoleAssignment("app-sends-events", {
 *   scope: hubs.namespaceId,
 *   roleDefinitionId: Azure.EventHubs.EventHubsRole.AzureEventHubsDataSender,
 *   principalId: identity.principalId,
 *   principalType: "ServicePrincipal",
 * });
 * ```
 *
 * @resource
 */
export const Namespace = Resource<Namespace>("Azure.EventHubs.Namespace");

const namespaceName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 50, suffixLength: 8 });

const getNamespace = (resourceGroup: string, name: string) =>
  Effect.flatMap(eventHubClient, (client) =>
    orUndefinedIfNotFound(azure("namespaces.get", () => client.namespaces.get(resourceGroup, name))),
  );

const toAttrs = (resourceGroup: string, name: string, ns: EHNamespace): NamespaceAttributes => ({
  name,
  namespaceName: name,
  namespaceId: ns.id!,
  serviceBusEndpoint: ns.serviceBusEndpoint ?? `https://${name}.servicebus.windows.net:443/`,
  fullyQualifiedNamespace: `${name}.servicebus.windows.net`,
  resourceGroup,
  location: ns.location ?? "",
  sku: ns.sku?.name ?? "",
  kafkaEnabled: ns.kafkaEnabled ?? false,
  tags: userTags(ns.tags),
});

export const NamespaceProvider = () =>
  Provider.succeed(Namespace, {
    stables: [
      "name",
      "namespaceName",
      "namespaceId",
      "serviceBusEndpoint",
      "fullyQualifiedNamespace",
      "resourceGroup",
      "location",
    ],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, ["zoneRedundant"]);
    }),

    list: () =>
      listOwned(
        "Microsoft.EventHub/namespaces",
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
      yield* ensureRegistered("Microsoft.EventHub");
      const client = yield* eventHubClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* namespaceName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const sku = news.sku ?? "Standard";
      const capacity = news.capacity ?? 1;
      const isAutoInflateEnabled = sku === "Standard" ? (news.isAutoInflateEnabled ?? false) : false;
      const maximumThroughputUnits = isAutoInflateEnabled ? news.maximumThroughputUnits : undefined;
      const disableLocalAuth = news.disableLocalAuth ?? false;
      const minimumTlsVersion = news.minimumTlsVersion ?? "1.2";

      // Observe, then PUT (an upsert) only when a managed setting differs.
      const observed = yield* getNamespace(resourceGroup, name);
      const inSync =
        observed !== undefined &&
        observed.sku?.name === sku &&
        (observed.sku?.capacity ?? 1) === capacity &&
        (observed.isAutoInflateEnabled ?? false) === isAutoInflateEnabled &&
        (!isAutoInflateEnabled || observed.maximumThroughputUnits === maximumThroughputUnits) &&
        (observed.disableLocalAuth ?? false) === disableLocalAuth &&
        (observed.minimumTlsVersion ?? "1.2") === minimumTlsVersion &&
        !tagsDiffer(observed.tags, tags);
      if (inSync) return toAttrs(resourceGroup, name, observed);

      const location = yield* resolveLocation(
        resourceGroup,
        news.location,
        observed?.location ?? output?.location,
      );
      const ns = yield* azure("namespaces.createOrUpdate", () =>
        client.namespaces.createOrUpdate(resourceGroup, name, {
          location,
          tags,
          sku: { name: sku, tier: sku, capacity },
          isAutoInflateEnabled,
          ...(maximumThroughputUnits !== undefined ? { maximumThroughputUnits } : {}),
          disableLocalAuth,
          minimumTlsVersion,
          zoneRedundant: news.zoneRedundant ?? false,
        }),
      );
      return toAttrs(resourceGroup, name, ns);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* eventHubClient;
      yield* ignoreNotFound(
        azure("namespaces.delete", () => client.namespaces.delete(output.resourceGroup, output.name)),
      );
    }),
  });
