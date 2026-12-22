import type { Route as SdkRoute } from "@azure/arm-cdn";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, hasCode, ignoreNotFound, orUndefinedIfNotFound, physicalName, retryWhile, sameName } from "../Arm.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { busyCodes, cdnClient } from "./Client.ts";

export interface RouteProps {
  /** Resource group of the profile. Changing it replaces the route. */
  resourceGroup: string;
  /** Name of the profile. Changing it replaces the route. */
  profile: string;
  /** Name of the endpoint. Changing it replaces the route. */
  endpoint: string;
  /** Name of the route. Generated when omitted. Changing it replaces it. */
  name?: string;
  /** ARM ID of the origin group (`OriginGroup.originGroupId`). */
  originGroupId: string;
  /** Path patterns the route matches. @default ["/*"] */
  patternsToMatch?: string[];
  /** ARM IDs of custom domains (`CustomDomain.customDomainId`) served by the route. */
  customDomainIds?: string[];
  /** Also serve the endpoint's `*.azurefd.net` host name. @default true */
  linkToDefaultDomain?: boolean;
  /** Protocols accepted from clients. @default ["Http", "Https"] */
  supportedProtocols?: Array<"Http" | "Https">;
  /** Redirect HTTP to HTTPS. @default true */
  httpsRedirect?: boolean;
  /** Protocol to the origin. @default "HttpsOnly" */
  forwardingProtocol?: "HttpOnly" | "HttpsOnly" | "MatchRequest";
  /** Path prefix added before the request path at the origin, e.g. `/static`. */
  originPath?: string;
  /** Caching, or omit for none. */
  caching?: {
    /** @default "IgnoreQueryString" */
    queryStringCachingBehavior?: "IgnoreQueryString" | "UseQueryString" | "IgnoreSpecifiedQueryStrings" | "IncludeSpecifiedQueryStrings";
    /** Comma-separated query parameters for the `*Specified*` behaviors. */
    queryParameters?: string;
    /** Compress these content types at the edge. */
    compressContentTypes?: string[];
  };
  /** @default true */
  enabled?: boolean;
}

export interface RouteAttributes {
  /** Name of the route. */
  name: string;
  /** ARM ID of the route. */
  routeId: string;
  /** Name of the endpoint. */
  endpoint: string;
  /** Name of the profile. */
  profile: string;
  /** Resource group of the profile. */
  resourceGroup: string;
}

export interface Route extends Resource<"Azure.FrontDoor.Route", RouteProps, RouteAttributes, never, Providers> {}

/**
 * A Front Door route (`Microsoft.Cdn/profiles/afdEndpoints/routes`): which
 * requests of an endpoint (by domain and path) go to which origin group,
 * with caching and protocol settings. See `Azure.FrontDoor.Profile`.
 *
 * @resource
 */
export const Route = Resource<Route>("Azure.FrontDoor.Route");

const routeName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 90 });

const getRoute = (resourceGroup: string, profile: string, endpoint: string, name: string) =>
  Effect.flatMap(cdnClient, (client) =>
    orUndefinedIfNotFound(azure("routes.get", () => client.routes.get(resourceGroup, profile, endpoint, name))),
  );

const retryBusy = retryWhile(hasCode(...busyCodes), { times: 18, spacing: "10 seconds" });

const lowerSorted = (xs: Array<string | undefined> | undefined) => (xs ?? []).map((x) => (x ?? "").toLowerCase()).sort();

const view = (r: SdkRoute) =>
  JSON.stringify({
    originGroup: (r.originGroup?.id ?? "").toLowerCase(),
    patterns: [...(r.patternsToMatch ?? [])].sort(),
    domains: lowerSorted(r.customDomains?.map((d) => d.id)),
    linkDefault: r.linkToDefaultDomain ?? "Enabled",
    protocols: [...(r.supportedProtocols ?? [])].sort(),
    redirect: r.httpsRedirect ?? "Disabled",
    forwarding: r.forwardingProtocol ?? "MatchRequest",
    originPath: r.originPath || null,
    cache: r.cacheConfiguration
      ? {
          qs: r.cacheConfiguration.queryStringCachingBehavior,
          params: r.cacheConfiguration.queryParameters || null,
          compress: r.cacheConfiguration.compressionSettings?.isCompressionEnabled
            ? [...(r.cacheConfiguration.compressionSettings.contentTypesToCompress ?? [])].sort()
            : null,
        }
      : null,
    enabled: r.enabledState ?? "Enabled",
  });

const desiredRoute = (news: RouteProps): SdkRoute => ({
  originGroup: { id: news.originGroupId },
  patternsToMatch: news.patternsToMatch ?? ["/*"],
  customDomains: (news.customDomainIds ?? []).map((id) => ({ id })),
  linkToDefaultDomain: (news.linkToDefaultDomain ?? true) ? "Enabled" : "Disabled",
  supportedProtocols: news.supportedProtocols ?? ["Http", "Https"],
  httpsRedirect: (news.httpsRedirect ?? true) ? "Enabled" : "Disabled",
  forwardingProtocol: news.forwardingProtocol ?? "HttpsOnly",
  originPath: news.originPath,
  cacheConfiguration: news.caching
    ? {
        queryStringCachingBehavior: news.caching.queryStringCachingBehavior ?? "IgnoreQueryString",
        queryParameters: news.caching.queryParameters,
        compressionSettings: news.caching.compressContentTypes?.length
          ? { isCompressionEnabled: true, contentTypesToCompress: news.caching.compressContentTypes }
          : { isCompressionEnabled: false },
      }
    : undefined,
  enabledState: (news.enabled ?? true) ? "Enabled" : "Disabled",
});

const toAttrs = (resourceGroup: string, profile: string, endpoint: string, name: string, r: SdkRoute): RouteAttributes => ({
  name,
  routeId: r.id!,
  endpoint,
  profile,
  resourceGroup,
});

export const RouteProvider = () =>
  Provider.succeed(Route, {
    stables: ["name", "routeId", "endpoint", "profile", "resourceGroup"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      for (const [key, current] of [
        ["name", output.name],
        ["endpoint", output.endpoint],
        ["profile", output.profile],
        ["resourceGroup", output.resourceGroup],
      ] as const) {
        if (n[key] === undefined) continue;
        if (typeof n[key] !== "string" || !sameName(n[key] as string, current))
          return { action: "replace", deleteFirst: true } as const;
      }
      return undefined;
    }),

    // Not an ARM-tracked resource: deleted with its endpoint.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const profile = output?.profile ?? olds.profile;
      const endpoint = output?.endpoint ?? olds.endpoint;
      const name = output?.name ?? (yield* routeName(id, olds.name));
      const observed = yield* getRoute(resourceGroup, profile, endpoint, name);
      return observed === undefined ? undefined : toAttrs(resourceGroup, profile, endpoint, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* cdnClient;
      const { resourceGroup, profile, endpoint } = news;
      const name = news.name ?? output?.name ?? (yield* routeName(id, undefined));
      const desired = desiredRoute(news);

      let observed = yield* getRoute(resourceGroup, profile, endpoint, name);
      if (observed === undefined || view(observed) !== view(desired)) {
        observed = yield* azure("routes.create", () =>
          client.routes.create(resourceGroup, profile, endpoint, name, desired),
        ).pipe(retryBusy);
      }
      return toAttrs(resourceGroup, profile, endpoint, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* cdnClient;
      yield* ignoreNotFound(
        azure("routes.delete", () => client.routes.delete(output.resourceGroup, output.profile, output.endpoint, output.name)),
      ).pipe(retryBusy);
    }),
  });
