import type { HostNameBinding as SdkHostNameBinding } from "@azure/arm-appservice";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, orUndefinedIfNotFound, sameName } from "../Arm.ts";
import { webClient } from "../Clients.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";

export interface HostnameBindingProps {
  /** Resource group of the web app. Changing it replaces the binding. */
  resourceGroup: string;
  /** Name of the web app (`app.name`). Changing it replaces the binding. */
  webAppName: string;
  /** Bind to this deployment slot instead of the app itself. Changing it replaces the binding. */
  slot?: string;
  /** Custom host name, e.g. `www.example.com`. Changing it replaces the binding. */
  hostName: string;
  /**
   * Thumbprint of a certificate in the app's resource group to serve the
   * host name over HTTPS (SNI). When omitted the binding's TLS settings are
   * left as they are, so `Azure.Web.CertificateBinding` can manage them
   * (needed for an App Service managed certificate, which can only be issued
   * once the host name is bound).
   */
  certificateThumbprint?: string;
}

export interface HostnameBindingAttributes {
  /** The custom host name. */
  hostName: string;
  /** ARM ID of the binding. */
  hostnameBindingId: string;
  /** Resource group of the web app. */
  resourceGroup: string;
  /** Name of the web app. */
  webAppName: string;
  /** Deployment slot, if bound to one. */
  slot: string | undefined;
  /** TLS state: `Disabled`, `SniEnabled` or `IpBasedEnabled`. */
  sslState: string;
}

export interface HostnameBinding extends Resource<
  "Azure.Web.HostnameBinding",
  HostnameBindingProps,
  HostnameBindingAttributes,
  never,
  Providers
> {}

/**
 * A custom host name on a web app or deployment slot
 * (`Microsoft.Web/sites/hostNameBindings`).
 *
 * Azure checks domain ownership when binding: publish a `CNAME` from the host
 * name to the app's `defaultHostName` (or an `A` record to its IP) and a
 * `TXT` record `asuid.<host>` holding the app's `customDomainVerificationId`
 * before deploying the binding. Bindings carry no tags, so an existing
 * binding of the same host name is adopted silently.
 *
 * ### Binding a Domain
 * **Example:** `www` subdomain from a public DNS zone, with a free managed certificate
 * ```typescript
 * const cname = yield* Azure.Network.DnsRecordSet("www-cname", {
 *   resourceGroup: zone.resourceGroup,
 *   zone: zone.name,
 *   name: "www",
 *   type: "CNAME",
 *   records: app.defaultHostName,
 * });
 * const verify = yield* Azure.Network.DnsRecordSet("www-verify", {
 *   resourceGroup: zone.resourceGroup,
 *   zone: zone.name,
 *   name: "asuid.www",
 *   type: "TXT",
 *   records: [app.customDomainVerificationId],
 * });
 * const www = yield* Azure.Web.HostnameBinding("www", {
 *   resourceGroup: app.resourceGroup,
 *   webAppName: app.name,
 *   hostName: Output.interpolate`www.${zone.name}`,
 * });
 * const cert = yield* Azure.Web.ManagedCertificate("www-cert", {
 *   resourceGroup: app.resourceGroup,
 *   serverFarmId: plan.appServicePlanId,
 *   canonicalName: www.hostName,
 * });
 * yield* Azure.Web.CertificateBinding("www-tls", {
 *   resourceGroup: app.resourceGroup,
 *   webAppName: app.name,
 *   hostName: www.hostName,
 *   thumbprint: cert.thumbprint,
 * });
 * ```
 *
 * @resource
 */
export const HostnameBinding = Resource<HostnameBinding>("Azure.Web.HostnameBinding");

/** Get a host name binding of an app or a slot. */
export const getBinding = (resourceGroup: string, app: string, slot: string | undefined, hostName: string) =>
  Effect.flatMap(webClient, (client) =>
    orUndefinedIfNotFound(
      slot === undefined
        ? azure("webApps.getHostNameBinding", () => client.webApps.getHostNameBinding(resourceGroup, app, hostName))
        : azure("webApps.getHostNameBindingSlot", () =>
            client.webApps.getHostNameBindingSlot(resourceGroup, app, slot, hostName),
          ),
    ),
  );

/** Create or update a host name binding of an app or a slot. */
export const putBinding = (
  resourceGroup: string,
  app: string,
  slot: string | undefined,
  hostName: string,
  binding: SdkHostNameBinding,
) =>
  Effect.flatMap(webClient, (client) =>
    slot === undefined
      ? azure("webApps.createOrUpdateHostNameBinding", () =>
          client.webApps.createOrUpdateHostNameBinding(resourceGroup, app, hostName, binding),
        )
      : azure("webApps.createOrUpdateHostNameBindingSlot", () =>
          client.webApps.createOrUpdateHostNameBindingSlot(resourceGroup, app, hostName, slot, binding),
        ),
  );

/** TLS fields of a binding as compared: state and upper-cased thumbprint. */
export const tlsOf = (binding: { sslState?: string; thumbprint?: string }) => ({
  sslState: binding.sslState ?? "Disabled",
  thumbprint: (binding.sslState ?? "Disabled") === "Disabled" ? "" : (binding.thumbprint ?? "").toUpperCase(),
});

const toAttrs = (
  resourceGroup: string,
  app: string,
  slot: string | undefined,
  hostName: string,
  binding: SdkHostNameBinding,
): HostnameBindingAttributes => ({
  hostName,
  hostnameBindingId: binding.id!,
  resourceGroup,
  webAppName: app,
  slot,
  sslState: binding.sslState ?? "Disabled",
});

export const HostnameBindingProvider = () =>
  Provider.succeed(HostnameBinding, {
    stables: ["hostName", "hostnameBindingId", "resourceGroup", "webAppName", "slot"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      for (const [key, current] of [
        ["resourceGroup", output.resourceGroup],
        ["webAppName", output.webAppName],
        ["hostName", output.hostName],
      ] as const) {
        if (!isResolved(n[key]) || !sameName(n[key] as string, current))
          return { action: "replace", deleteFirst: true } as const;
      }
      if (!isResolved(n.slot) || (n.slot ?? "").toString().toLowerCase() !== (output.slot ?? "").toLowerCase())
        return { action: "replace", deleteFirst: true } as const;
      return undefined;
    }),

    // Untagged child resource: deleted with its app, nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const app = output?.webAppName ?? olds.webAppName;
      const slot = output?.slot ?? olds.slot;
      const hostName = output?.hostName ?? olds.hostName;
      const observed = yield* getBinding(resourceGroup, app, slot, hostName);
      return observed === undefined ? undefined : toAttrs(resourceGroup, app, slot, hostName, observed);
    }),

    reconcile: Effect.fn(function* ({ news }) {
      const { resourceGroup, webAppName: app, slot, hostName } = news;
      const observed = yield* getBinding(resourceGroup, app, slot, hostName);
      const tls =
        news.certificateThumbprint === undefined
          ? undefined
          : { sslState: "SniEnabled" as const, thumbprint: news.certificateThumbprint.toUpperCase() };
      if (observed !== undefined && (tls === undefined || JSON.stringify(tlsOf(observed)) === JSON.stringify(tls)))
        return toAttrs(resourceGroup, app, slot, hostName, observed);

      const binding = yield* putBinding(resourceGroup, app, slot, hostName, {
        siteName: app,
        hostNameType: "Verified",
        // Keep TLS settings someone else (CertificateBinding) manages.
        ...(tls ?? (observed === undefined ? {} : { sslState: observed.sslState, thumbprint: observed.thumbprint })),
      });
      return toAttrs(resourceGroup, app, slot, hostName, binding);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* webClient;
      const { resourceGroup, webAppName: app, slot, hostName } = output;
      yield* ignoreNotFound(
        slot === undefined
          ? azure("webApps.deleteHostNameBinding", () => client.webApps.deleteHostNameBinding(resourceGroup, app, hostName))
          : azure("webApps.deleteHostNameBindingSlot", () =>
              client.webApps.deleteHostNameBindingSlot(resourceGroup, app, slot, hostName),
            ),
      );
    }),
  });
