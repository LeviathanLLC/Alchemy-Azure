import type { AFDDomain } from "@azure/arm-cdn";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, hasCode, ignoreNotFound, orUndefinedIfNotFound, physicalName, retryWhile, sameName } from "../Arm.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { busyCodes, cdnClient, isTransient } from "./Client.ts";

export interface CustomDomainProps {
  /** Resource group of the profile. Changing it replaces the domain. */
  resourceGroup: string;
  /** Name of the profile. Changing it replaces the domain. */
  profile: string;
  /** Name of the domain resource. Generated when omitted. Changing it replaces it. */
  name?: string;
  /** The host name, e.g. `www.example.com`. Changing it replaces the domain. */
  hostName: string;
  /** ARM ID of the Azure DNS zone hosting the domain (`DnsZone.dnsZoneId`), if any. */
  azureDnsZoneId?: string;
  /** @default "TLS12" */
  minimumTlsVersion?: "TLS12" | "TLS13";
}

export interface CustomDomainAttributes {
  /** Name of the domain resource. */
  name: string;
  /** ARM ID of the domain: a route's `customDomainIds`. */
  customDomainId: string;
  /** The host name. */
  hostName: string;
  /**
   * Token for the `_dnsauth.<hostName>` TXT record that proves ownership.
   * Empty once the domain is validated.
   */
  validationToken: string;
  /** `Pending`, `Approved`, ... */
  validationState: string;
  /** Name of the profile. */
  profile: string;
  /** Resource group of the profile. */
  resourceGroup: string;
}

export interface CustomDomain extends Resource<
  "Azure.FrontDoor.CustomDomain",
  CustomDomainProps,
  CustomDomainAttributes,
  never,
  Providers
> {}

/**
 * A custom domain on a Front Door profile (`Microsoft.Cdn/profiles/customDomains`)
 * with a Front Door managed certificate. Front Door validates ownership
 * through a TXT record; it serves the domain once the domain's CNAME points
 * at the endpoint.
 *
 * ### Serving `www` from Front Door
 * **Example:** Domain, ownership record, CNAME and route
 * ```typescript
 * const domain = yield* Azure.FrontDoor.CustomDomain("www", {
 *   resourceGroup, profile: fd.name, hostName: "www.example.com", azureDnsZoneId: zone.dnsZoneId,
 * });
 * yield* Azure.Network.DnsRecordSet("www-validation", {
 *   resourceGroup, zone: zone.name, name: "_dnsauth.www", type: "TXT", records: [domain.validationToken], ttl: 300,
 * });
 * yield* Azure.Network.DnsRecordSet("www", {
 *   resourceGroup, zone: zone.name, name: "www", type: "CNAME", records: endpoint.hostName,
 * });
 * yield* Azure.FrontDoor.Route("all", {
 *   resourceGroup, profile: fd.name, endpoint: endpoint.name, originGroupId: origins.originGroupId,
 *   customDomainIds: [domain.customDomainId],
 * });
 * ```
 *
 * @resource
 */
export const CustomDomain = Resource<CustomDomain>("Azure.FrontDoor.CustomDomain");

const domainName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 90 });

const getDomain = (resourceGroup: string, profile: string, name: string) =>
  Effect.flatMap(cdnClient, (client) =>
    orUndefinedIfNotFound(azure("afdCustomDomains.get", () => client.afdCustomDomains.get(resourceGroup, profile, name))),
  );

const retryBusy = retryWhile(hasCode(...busyCodes), { times: 18, spacing: "10 seconds" });

const toAttrs = (resourceGroup: string, profile: string, name: string, d: AFDDomain): CustomDomainAttributes => ({
  name,
  customDomainId: d.id!,
  hostName: d.hostName ?? "",
  validationToken: d.validationProperties?.validationToken ?? "",
  validationState: d.domainValidationState ?? "",
  profile,
  resourceGroup,
});

export const CustomDomainProvider = () =>
  Provider.succeed(CustomDomain, {
    stables: ["name", "customDomainId", "hostName", "profile", "resourceGroup"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      for (const [key, current] of [
        ["name", output.name],
        ["profile", output.profile],
        ["resourceGroup", output.resourceGroup],
        ["hostName", output.hostName],
      ] as const) {
        if (n[key] === undefined) continue;
        if (typeof n[key] !== "string" || !sameName(n[key] as string, current))
          return { action: "replace", deleteFirst: true } as const;
      }
      return undefined;
    }),

    // Not an ARM-tracked resource: deleted with its profile.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const profile = output?.profile ?? olds.profile;
      const name = output?.name ?? (yield* domainName(id, olds.name));
      const observed = yield* getDomain(resourceGroup, profile, name);
      return observed === undefined ? undefined : toAttrs(resourceGroup, profile, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* cdnClient;
      const { resourceGroup, profile } = news;
      const name = news.name ?? output?.name ?? (yield* domainName(id, undefined));
      const minimumTlsVersion = news.minimumTlsVersion ?? "TLS12";

      let observed = yield* getDomain(resourceGroup, profile, name);
      // A domain an earlier attempt left Failed can't be fixed in place: start over.
      if (observed?.provisioningState === "Failed") {
        yield* ignoreNotFound(azure("afdCustomDomains.delete", () => client.afdCustomDomains.delete(resourceGroup, profile, name)));
        observed = undefined;
      }
      if (
        observed === undefined ||
        (observed.tlsSettings?.minimumTlsVersion ?? "TLS12") !== minimumTlsVersion ||
        (observed.azureDnsZone?.id ?? "").toLowerCase() !== (news.azureDnsZoneId ?? "").toLowerCase()
      ) {
        const create = azure("afdCustomDomains.create", () =>
          client.afdCustomDomains.create(resourceGroup, profile, name, {
            hostName: news.hostName,
            azureDnsZone: news.azureDnsZoneId ? { id: news.azureDnsZoneId } : undefined,
            tlsSettings: { certificateType: "ManagedCertificate", minimumTlsVersion },
          }),
        );
        // Front Door sometimes fails a new domain on its side ("error on our end") and leaves it
        // Failed, where re-sending the same PUT keeps failing: delete it and create it afresh.
        observed = yield* create.pipe(
          Effect.tapError((error) =>
            isTransient(error) && observed === undefined
              ? ignoreNotFound(azure("afdCustomDomains.delete", () => client.afdCustomDomains.delete(resourceGroup, profile, name)))
              : Effect.void,
          ),
          retryWhile(isTransient, { times: 4, spacing: "30 seconds" }),
        );
      }
      return toAttrs(resourceGroup, profile, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* cdnClient;
      yield* ignoreNotFound(
        azure("afdCustomDomains.delete", () =>
          client.afdCustomDomains.delete(output.resourceGroup, output.profile, output.name),
        ),
      ).pipe(retryBusy);
    }),
  });
