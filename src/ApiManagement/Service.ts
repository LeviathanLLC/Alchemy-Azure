import type { ApiManagementServiceResource } from "@azure/arm-apimanagement";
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
  normalizeLocation,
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
import { apiManagementClient, retryBusy } from "./Client.ts";

export type ServiceSku = "Consumption" | "Developer" | "Basic" | "Standard" | "Premium" | "BasicV2" | "StandardV2";

export interface ServiceProps {
  /** Resource group to create the service in. Changing it replaces the service. */
  resourceGroup: string;
  /**
   * Globally unique service name: 1-50 letters, digits and `-`, starting
   * with a letter. It becomes `<name>.azure-api.net`. Generated when
   * omitted. Changing it replaces the service.
   */
  name?: string;
  /**
   * Location of the service. Changing it replaces the service.
   * @default the resource group's location
   */
  location?: string;
  /**
   * Pricing tier. `Consumption` is serverless (billed per call, ready in
   * minutes); classic tiers take 30-45 minutes to create. Changing it
   * replaces the service.
   * @default "Consumption"
   */
  sku?: ServiceSku;
  /** Scale units. Always 0 on Consumption. @default 1 (0 on Consumption) */
  capacity?: number;
  /** Publisher email Azure sends service notifications to. Required by Azure. */
  publisherEmail: string;
  /** Publisher (organization) name shown in the developer portal. Required by Azure. */
  publisherName: string;
  /** Sender address of notification emails. Omitted: left as Azure has it. */
  notificationSenderEmail?: string;
  /** Allow access from the public internet. Omitted: left as Azure has it (`Enabled`). */
  publicNetworkAccess?: "Enabled" | "Disabled";
  /** Give the service a system-assigned identity, e.g. to read Key Vault named values. @default false */
  systemAssignedIdentity?: boolean;
  /**
   * Service settings such as TLS protocol and cipher switches
   * (`Microsoft.WindowsAzure.ApiManagement.Gateway.Security.Protocols.Tls10`:
   * `"False"`). Only the keys listed are managed.
   */
  customProperties?: Record<string, string>;
  /**
   * Purge the service after deleting it. API Management keeps deleted
   * services for 48 hours, holding the name and the subscription's quota.
   * @default true
   */
  purgeOnDelete?: boolean;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface ServiceAttributes {
  /** Name of the service. */
  name: string;
  /** Name of the service (alias of `name`). */
  serviceName: string;
  /** ARM ID of the service: use it as a role-assignment scope. */
  serviceId: string;
  /** Gateway URL, e.g. `https://my-apim.azure-api.net`. */
  gatewayUrl: string;
  /** Management API URL (classic tiers). */
  managementApiUrl: string | undefined;
  /** Developer portal URL (tiers that have one). */
  developerPortalUrl: string | undefined;
  /** Pricing tier. */
  sku: string;
  /** Principal ID of the system-assigned identity, if enabled. */
  principalId: string | undefined;
  /** Resource group of the service. */
  resourceGroup: string;
  /** Location of the service. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface Service extends Resource<
  "Azure.ApiManagement.Service",
  ServiceProps,
  ServiceAttributes,
  never,
  Providers
> {}

/**
 * An API Management service (`Microsoft.ApiManagement/service`): a gateway
 * in front of your APIs, with policies, products and subscription keys.
 * Consumption by default: serverless, billed per call, ready in minutes.
 *
 * Deleted services are soft-deleted for 48 hours; this resource purges its
 * own service on delete unless `purgeOnDelete: false`.
 *
 * ### Creating a Service
 * **Example:** Consumption gateway
 * ```typescript
 * const apim = yield* Azure.ApiManagement.Service("gateway", {
 *   resourceGroup: group.resourceGroupName,
 *   publisherEmail: "api-team@contoso.com",
 *   publisherName: "Contoso",
 * });
 * // apim.gatewayUrl
 * ```
 *
 * @resource
 */
export const Service = Resource<Service>("Azure.ApiManagement.Service");

const serviceName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 50 });

const getService = (resourceGroup: string, name: string) =>
  Effect.flatMap(apiManagementClient, (client) =>
    orUndefinedIfNotFound(azure("apiManagementService.get", () => client.apiManagementService.get(resourceGroup, name))),
  );

const toAttrs = (resourceGroup: string, name: string, s: ApiManagementServiceResource): ServiceAttributes => ({
  name,
  serviceName: name,
  serviceId: s.id!,
  gatewayUrl: s.gatewayUrl ?? `https://${name}.azure-api.net`,
  managementApiUrl: s.managementApiUrl ?? undefined,
  developerPortalUrl: s.developerPortalUrl ?? undefined,
  sku: String(s.sku?.name ?? ""),
  principalId: s.identity?.principalId,
  resourceGroup,
  location: s.location ?? "",
  tags: userTags(s.tags),
});

const hasSystemIdentity = (s: ApiManagementServiceResource) => String(s.identity?.type ?? "").includes("SystemAssigned");

const STABLES: Array<keyof ServiceAttributes> = [
  "name",
  "serviceName",
  "serviceId",
  "gatewayUrl",
  "sku",
  "resourceGroup",
  "location",
];

const capacityOf = (news: ServiceProps) => news.capacity ?? ((news.sku ?? "Consumption") === "Consumption" ? 0 : 1);

export const ServiceProvider = () =>
  Provider.succeed(Service, {
    stables: STABLES,

    diff: Effect.fn(function* ({ news, olds, output }) {
      const replace = armDiff(news, output, olds, ["sku"]);
      return replace ?? (output === undefined ? undefined : identityDiff(news, olds, STABLES));
    }),

    list: () =>
      listOwned("Microsoft.ApiManagement/service", (r) =>
        getService(r.resourceGroup, r.name).pipe(Effect.map((s) => s && toAttrs(r.resourceGroup, r.name, s))),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* serviceName(id, olds.name));
      const observed = yield* getService(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.ApiManagement");
      const client = yield* apiManagementClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* serviceName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const capacity = capacityOf(news);
      const identity = news.systemAssignedIdentity ?? false;

      let observed = yield* getService(resourceGroup, name);
      const customInSync = (s: ApiManagementServiceResource) =>
        Object.entries(news.customProperties ?? {}).every(
          ([k, v]) => String(s.customProperties?.[k] ?? "").toLowerCase() === v.toLowerCase(),
        );
      const inSync =
        observed !== undefined &&
        (observed.sku?.capacity ?? 0) === capacity &&
        observed.publisherEmail === news.publisherEmail &&
        observed.publisherName === news.publisherName &&
        (news.notificationSenderEmail === undefined || observed.notificationSenderEmail === news.notificationSenderEmail) &&
        (news.publicNetworkAccess === undefined ||
          String(observed.publicNetworkAccess ?? "Enabled").toLowerCase() === news.publicNetworkAccess.toLowerCase()) &&
        hasSystemIdentity(observed) === identity &&
        customInSync(observed) &&
        !tagsDiffer(observed.tags, tags);

      if (!inSync) {
        const location = observed?.location ?? (yield* resolveLocation(resourceGroup, news.location, output?.location));
        const customProperties =
          news.customProperties === undefined
            ? observed?.customProperties
            : { ...observed?.customProperties, ...news.customProperties };
        observed = yield* azure("apiManagementService.createOrUpdate", () =>
          client.apiManagementService.beginCreateOrUpdateAndWait(resourceGroup, name, {
            location,
            tags,
            sku: { name: news.sku ?? "Consumption", capacity },
            publisherEmail: news.publisherEmail,
            publisherName: news.publisherName,
            identity: { type: identity ? "SystemAssigned" : "None" },
            ...(news.notificationSenderEmail !== undefined ? { notificationSenderEmail: news.notificationSenderEmail } : {}),
            ...(news.publicNetworkAccess !== undefined ? { publicNetworkAccess: news.publicNetworkAccess } : {}),
            ...(customProperties && Object.keys(customProperties).length > 0 ? { customProperties } : {}),
          }),
        ).pipe(retryBusy);
      }
      return toAttrs(resourceGroup, name, observed!);
    }),

    delete: Effect.fn(function* ({ olds, output }) {
      const client = yield* apiManagementClient;
      yield* ignoreNotFound(
        azure("apiManagementService.delete", () =>
          client.apiManagementService.beginDeleteAndWait(output.resourceGroup, output.name),
        ),
      ).pipe(retryBusy);
      // Purge exactly this service (name + location): never other soft-deleted services.
      if ((olds?.purgeOnDelete ?? true) && output.location) {
        yield* ignoreNotFound(
          azure("deletedServices.purge", () =>
            client.deletedServices.beginPurgeAndWait(output.name, normalizeLocation(output.location)),
          ),
        );
      }
    }),
  });
