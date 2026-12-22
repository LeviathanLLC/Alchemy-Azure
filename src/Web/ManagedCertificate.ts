import type { Certificate } from "@azure/arm-appservice";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import {
  azure,
  AzureError,
  desiredTags,
  ensureRegistered,
  ignoreNotFound,
  isOwned,
  orUndefinedIfNotFound,
  physicalName,
  resolveLocation,
  retryWhile,
  tagsDiffer,
  userTags,
} from "../Arm.ts";
import { webClient } from "../Clients.ts";
import { armDiff } from "../internal/Diff.ts";
import { listOwned } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";

export interface ManagedCertificateProps {
  /** Resource group to create the certificate in (the web app's). Changing it replaces the certificate. */
  resourceGroup: string;
  /** ARM ID of the App Service plan of the app the host name is bound to. Changing it replaces the certificate. */
  serverFarmId: string;
  /**
   * Host name to issue the certificate for, already bound to an app on the
   * plan (`hostnameBinding.hostName`). Changing it replaces the certificate.
   */
  canonicalName: string;
  /** Certificate resource name. Generated when omitted. Changing it replaces the certificate. */
  name?: string;
  /**
   * Location; must be the plan's. Changing it replaces the certificate.
   * @default the resource group's location
   */
  location?: string;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface ManagedCertificateAttributes {
  /** Name of the certificate resource. */
  name: string;
  /** ARM ID of the certificate. */
  certificateId: string;
  /** Thumbprint: pass it to `Azure.Web.CertificateBinding`. */
  thumbprint: string;
  /** Host name the certificate is issued for. */
  canonicalName: string;
  /** Expiry, ISO 8601. App Service renews managed certificates itself. */
  expirationDate: string | undefined;
  /** Resource group of the certificate. */
  resourceGroup: string;
  /** Location of the certificate. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface ManagedCertificate extends Resource<
  "Azure.Web.ManagedCertificate",
  ManagedCertificateProps,
  ManagedCertificateAttributes,
  never,
  Providers
> {}

/**
 * A free App Service managed certificate (`Microsoft.Web/certificates`) for a
 * custom host name bound to a web app. App Service issues and renews it;
 * serve it with `Azure.Web.CertificateBinding`. Issuing takes a few minutes,
 * and needs the host name's DNS to point at the app (a `CNAME` for
 * subdomains). Basic tier or higher; not for wildcard names.
 *
 * ### Issuing a Certificate
 * **Example:** Certificate for a bound `www` host name
 * ```typescript
 * const cert = yield* Azure.Web.ManagedCertificate("www-cert", {
 *   resourceGroup: app.resourceGroup,
 *   serverFarmId: plan.appServicePlanId,
 *   canonicalName: www.hostName,
 * });
 * ```
 *
 * @resource
 */
export const ManagedCertificate = Resource<ManagedCertificate>("Azure.Web.ManagedCertificate");

const certificateName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 60 });

const getCertificate = (resourceGroup: string, name: string) =>
  Effect.flatMap(webClient, (client) =>
    orUndefinedIfNotFound(azure("certificates.get", () => client.certificates.get(resourceGroup, name))),
  );

const toAttrs = (resourceGroup: string, name: string, cert: Certificate): ManagedCertificateAttributes => ({
  name,
  certificateId: cert.id!,
  thumbprint: cert.thumbprint ?? "",
  canonicalName: cert.canonicalName ?? cert.hostNames?.[0] ?? "",
  expirationDate: cert.expirationDate === undefined ? undefined : new Date(cert.expirationDate).toISOString(),
  resourceGroup,
  location: cert.location,
  tags: userTags(cert.tags),
});

const pending = (name: string) =>
  new AzureError({
    operation: "certificates.get",
    statusCode: undefined,
    code: "AlchemyCertificatePending",
    message: `managed certificate ${name} has not been issued yet`,
  });

export const ManagedCertificateProvider = () =>
  Provider.succeed(ManagedCertificate, {
    stables: ["name", "certificateId", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, ["canonicalName", "serverFarmId"]);
    }),

    list: () =>
      listOwned("Microsoft.Web/certificates", (r) =>
        getCertificate(r.resourceGroup, r.name).pipe(Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o))),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* certificateName(id, olds.name));
      const observed = yield* getCertificate(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Web");
      const client = yield* webClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* certificateName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);

      const observed = yield* getCertificate(resourceGroup, name);
      if (observed !== undefined && observed.thumbprint && !tagsDiffer(observed.tags, tags))
        return toAttrs(resourceGroup, name, observed);

      if (observed === undefined || tagsDiffer(observed.tags, tags)) {
        const location = yield* resolveLocation(resourceGroup, news.location, observed?.location ?? output?.location);
        // Issuing is asynchronous: Azure answers 202 Accepted, which this SDK
        // version reports as an error. The certificate appears once issued.
        yield* azure("certificates.createOrUpdate", () =>
          client.certificates.createOrUpdate(resourceGroup, name, {
            location,
            serverFarmId: news.serverFarmId,
            canonicalName: news.canonicalName,
            tags,
          }),
        ).pipe(Effect.catchIf((e) => e.statusCode === 202, () => Effect.void));
      }

      // Wait for issuance (minutes): until the certificate exists with a thumbprint.
      const issued = yield* getCertificate(resourceGroup, name).pipe(
        Effect.flatMap((c) => (c?.thumbprint ? Effect.succeed(c) : Effect.fail(pending(name)))),
        retryWhile((e) => e.code === "AlchemyCertificatePending", { times: 60, spacing: "10 seconds" }),
      );
      return toAttrs(resourceGroup, name, issued);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* webClient;
      // A certificate still served by a binding can't be deleted; bindings go first.
      yield* ignoreNotFound(
        azure("certificates.delete", () => client.certificates.delete(output.resourceGroup, output.name)).pipe(
          retryWhile((e) => e.statusCode === 409, { times: 6, spacing: "10 seconds" }),
        ),
      );
    }),
  });
