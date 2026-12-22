import type { CommunicationServiceResource } from "@azure/arm-communication";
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
  tagsDiffer,
  userTags,
} from "../Arm.ts";
import { armDiff } from "../internal/Diff.ts";
import { identityDiff } from "../internal/IdentityDiff.ts";
import { listOwned } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { communicationClient } from "./Client.ts";

export interface CommunicationServiceProps {
  /** Resource group to create the service in. Changing it replaces the service. */
  resourceGroup: string;
  /**
   * Globally unique name (1-63 letters, digits and `-`): the endpoint is
   * `https://<name>.<geo>.communication.azure.com`. Generated when omitted.
   * Changing it replaces the service.
   */
  name?: string;
  /**
   * Where data is stored at rest, e.g. `"United States"`, `"Europe"`,
   * `"UK"`. Linked email domains must use the same one. Changing it replaces
   * the service.
   * @default "United States"
   */
  dataLocation?: string;
  /**
   * ARM IDs of email domains (`Azure.Communication.EmailDomain`'s
   * `domainId`) that can send through this service.
   * @default []
   */
  linkedDomains?: string[];
  /** Turn off access keys so callers must use Entra ID. @default false */
  disableLocalAuth?: boolean;
  /** Allow access from public networks. @default "Enabled" */
  publicNetworkAccess?: "Enabled" | "Disabled";
  /** Enable the system-assigned identity. @default false */
  systemAssignedIdentity?: boolean;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface CommunicationServiceAttributes {
  /** Name of the service. */
  name: string;
  /** ARM ID of the service: the scope for role assignments. */
  communicationServiceId: string;
  /** Resource group of the service. */
  resourceGroup: string;
  /** Location (always `global`). */
  location: string;
  /** Data location. */
  dataLocation: string;
  /** Host name, e.g. `<name>.unitedstates.communication.azure.com`. */
  hostName: string;
  /** Endpoint URL for the Communication SDKs (`https://<hostName>/`). */
  endpoint: string;
  /** Immutable ID of the service (survives renames on Azure's side). */
  immutableResourceId: string;
  /** Primary access key. Empty when `disableLocalAuth` is on. */
  primaryKey: Redacted.Redacted<string>;
  /** Primary connection string (`endpoint=...;accesskey=...`). Empty when `disableLocalAuth` is on. */
  primaryConnectionString: Redacted.Redacted<string>;
  /** Object ID of the system-assigned identity, when enabled. */
  principalId: string | undefined;
  /** User tags. */
  tags: Record<string, string>;
}

export interface CommunicationService extends Resource<
  "Azure.Communication.CommunicationService",
  CommunicationServiceProps,
  CommunicationServiceAttributes,
  never,
  Providers
> {}

/**
 * An Azure Communication Services resource
 * (`Microsoft.Communication/communicationServices`): email, SMS, chat and
 * calling, billed per use. Link email domains to send email through it.
 *
 * ### Creating a Communication Service
 * **Example:** Email with an Azure-managed domain
 * ```typescript
 * const email = yield* Azure.Communication.EmailService("email", { resourceGroup });
 * const domain = yield* Azure.Communication.EmailDomain("azure-domain", {
 *   resourceGroup,
 *   emailService: email.name,
 * });
 * const acs = yield* Azure.Communication.CommunicationService("acs", {
 *   resourceGroup,
 *   linkedDomains: [domain.domainId],
 * });
 * // Send from: Output.interpolate`DoNotReply@${domain.mailFromSenderDomain}`
 * ```
 *
 * @resource
 */
export const CommunicationService = Resource<CommunicationService>("Azure.Communication.CommunicationService");

const serviceName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 63, lowercase: true });

const getService = (resourceGroup: string, name: string) =>
  Effect.flatMap(communicationClient, (client) =>
    orUndefinedIfNotFound(azure("communicationServices.get", () => client.communicationServices.get(resourceGroup, name))),
  );

const getKeys = (resourceGroup: string, name: string, disableLocalAuth: boolean | undefined) =>
  disableLocalAuth
    ? Effect.succeed({ primaryKey: "", primaryConnectionString: "" })
    : Effect.flatMap(communicationClient, (client) =>
        azure("communicationServices.listKeys", () => client.communicationServices.listKeys(resourceGroup, name)),
      );

const toAttrs = (
  resourceGroup: string,
  name: string,
  service: CommunicationServiceResource,
  keys: { primaryKey?: string; primaryConnectionString?: string },
): CommunicationServiceAttributes => ({
  name,
  communicationServiceId: service.id!,
  resourceGroup,
  location: service.location ?? "global",
  dataLocation: service.dataLocation ?? "",
  hostName: service.hostName ?? "",
  endpoint: service.hostName ? `https://${service.hostName}/` : "",
  immutableResourceId: service.immutableResourceId ?? "",
  primaryKey: Redacted.make(keys.primaryKey ?? ""),
  primaryConnectionString: Redacted.make(keys.primaryConnectionString ?? ""),
  principalId: service.identity?.principalId,
  tags: userTags(service.tags),
});

const sortedIds = (ids: readonly string[] | undefined) => [...(ids ?? [])].map((i) => i.toLowerCase()).sort();

/** The mutable settings, as compared with what Azure reports. */
const settingsView = (service: CommunicationServiceResource) => ({
  linkedDomains: sortedIds(service.linkedDomains),
  disableLocalAuth: service.disableLocalAuth ?? false,
  publicNetworkAccess: service.publicNetworkAccess ?? "Enabled",
  systemIdentity: (service.identity?.type ?? "None").includes("SystemAssigned"),
});

export const CommunicationServiceProvider = () =>
  Provider.succeed(CommunicationService, {
    stables: ["name", "communicationServiceId", "resourceGroup", "location", "dataLocation", "hostName", "endpoint", "immutableResourceId"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      const replace = armDiff(news, output, olds, ["dataLocation"]);
      return (
        replace ??
        (output === undefined
          ? undefined
          : identityDiff(news, olds, ["name", "communicationServiceId", "resourceGroup", "location", "dataLocation", "hostName", "endpoint", "immutableResourceId"]))
      );
    }),

    list: () =>
      listOwned("Microsoft.Communication/communicationServices", (r) =>
        getService(r.resourceGroup, r.name).pipe(
          Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o, {})),
        ),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* serviceName(id, olds.name));
      const observed = yield* getService(resourceGroup, name);
      if (observed === undefined) return undefined;
      const keys = yield* getKeys(resourceGroup, name, observed.disableLocalAuth);
      const attrs = toAttrs(resourceGroup, name, observed, keys);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Communication");
      const client = yield* communicationClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* serviceName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const desired = {
        linkedDomains: sortedIds(news.linkedDomains),
        disableLocalAuth: news.disableLocalAuth ?? false,
        publicNetworkAccess: news.publicNetworkAccess ?? "Enabled",
        systemIdentity: news.systemAssignedIdentity ?? false,
      };

      let observed = yield* getService(resourceGroup, name);
      const inSync =
        observed !== undefined &&
        JSON.stringify(settingsView(observed)) === JSON.stringify(desired) &&
        !tagsDiffer(observed.tags, tags);
      if (!inSync) {
        // PUT is an upsert; the data location can only be set at creation.
        observed = yield* azure("communicationServices.createOrUpdate", () =>
          client.communicationServices.createOrUpdate(resourceGroup, name, {
            location: "global",
            tags,
            identity: { type: desired.systemIdentity ? "SystemAssigned" : "None" },
            dataLocation: observed?.dataLocation ?? news.dataLocation ?? "United States",
            linkedDomains: [...(news.linkedDomains ?? [])],
            disableLocalAuth: desired.disableLocalAuth,
            publicNetworkAccess: desired.publicNetworkAccess,
          }),
        );
      }
      const keys = yield* getKeys(resourceGroup, name, desired.disableLocalAuth);
      return toAttrs(resourceGroup, name, observed!, keys);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* communicationClient;
      yield* ignoreNotFound(
        azure("communicationServices.delete", () =>
          client.communicationServices.delete(output.resourceGroup, output.name),
        ),
      );
    }),
  });
