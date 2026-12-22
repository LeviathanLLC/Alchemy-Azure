import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { sameName } from "../Arm.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { getBinding, putBinding, tlsOf } from "./HostnameBinding.ts";

export interface CertificateBindingProps {
  /** Resource group of the web app. Changing it replaces the binding. */
  resourceGroup: string;
  /** Name of the web app (`app.name`). Changing it replaces the binding. */
  webAppName: string;
  /** Deployment slot the host name is bound to, if any. Changing it replaces the binding. */
  slot?: string;
  /** A host name already bound to the app (`hostnameBinding.hostName`). Changing it replaces the binding. */
  hostName: string;
  /** Thumbprint of the certificate to serve (`certificate.thumbprint`). */
  thumbprint: string;
  /** How the certificate is served. @default "SniEnabled" */
  sslState?: "SniEnabled" | "IpBasedEnabled";
}

export interface CertificateBindingAttributes {
  /** The host name served over HTTPS. */
  hostName: string;
  /** Resource group of the web app. */
  resourceGroup: string;
  /** Name of the web app. */
  webAppName: string;
  /** Deployment slot, if any. */
  slot: string | undefined;
  /** Thumbprint of the served certificate. */
  thumbprint: string;
  /** TLS state. */
  sslState: string;
}

export interface CertificateBinding extends Resource<
  "Azure.Web.CertificateBinding",
  CertificateBindingProps,
  CertificateBindingAttributes,
  never,
  Providers
> {}

/**
 * Serves a certificate for a custom host name of a web app or slot: the TLS
 * half of a `Microsoft.Web/sites/hostNameBindings` entry, kept apart from
 * `Azure.Web.HostnameBinding` because an App Service managed certificate can
 * only be issued after the host name is bound. Deleting it turns TLS off for
 * the host name and keeps the binding.
 *
 * ### Serving a Managed Certificate
 * **Example:** HTTPS for a bound host name
 * ```typescript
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
export const CertificateBinding = Resource<CertificateBinding>("Azure.Web.CertificateBinding");

export const CertificateBindingProvider = () =>
  Provider.succeed(CertificateBinding, {
    stables: ["hostName", "resourceGroup", "webAppName", "slot"],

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

    // A setting of a binding, not a resource of its own.
    list: listNone,

    read: Effect.fn(function* ({ olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const app = output?.webAppName ?? olds.webAppName;
      const slot = output?.slot ?? olds.slot;
      const hostName = output?.hostName ?? olds.hostName;
      const observed = yield* getBinding(resourceGroup, app, slot, hostName);
      if (observed === undefined || tlsOf(observed).sslState === "Disabled") return undefined;
      return {
        hostName,
        resourceGroup,
        webAppName: app,
        slot,
        thumbprint: tlsOf(observed).thumbprint,
        sslState: tlsOf(observed).sslState,
      };
    }),

    reconcile: Effect.fn(function* ({ news }) {
      const { resourceGroup, webAppName: app, slot, hostName } = news;
      const desired = { sslState: news.sslState ?? "SniEnabled", thumbprint: news.thumbprint.toUpperCase() };
      // Fails with NotFound when the host name isn't bound: bind it first.
      const observed = yield* getBinding(resourceGroup, app, slot, hostName);
      if (observed === undefined || JSON.stringify(tlsOf(observed)) !== JSON.stringify(desired)) {
        yield* putBinding(resourceGroup, app, slot, hostName, {
          siteName: app,
          hostNameType: observed?.hostNameType ?? "Verified",
          ...desired,
        });
      }
      return { hostName, resourceGroup, webAppName: app, slot, ...desired };
    }),

    delete: Effect.fn(function* ({ output }) {
      const { resourceGroup, webAppName: app, slot, hostName } = output;
      const observed = yield* getBinding(resourceGroup, app, slot, hostName);
      if (observed === undefined || tlsOf(observed).sslState === "Disabled") return;
      yield* putBinding(resourceGroup, app, slot, hostName, {
        siteName: app,
        hostNameType: observed.hostNameType ?? "Verified",
        sslState: "Disabled",
      });
    }),
  });
