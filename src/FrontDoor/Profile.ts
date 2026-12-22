import type { AFDEndpoint as SdkEndpoint, Profile as SdkProfile } from "@azure/arm-cdn";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import {
  azure,
  desiredTags,
  ensureRegistered,
  hasCode,
  ignoreNotFound,
  isOwned,
  orUndefinedIfNotFound,
  physicalName,
  retryWhile,
  sameName,
  tagsDiffer,
  userTags,
} from "../Arm.ts";
import { armDiff } from "../internal/Diff.ts";
import { listOwned } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { busyCodes, cdnClient } from "./Client.ts";

// ---------------------------------------------------------------------------
// Profile

export interface ProfileProps {
  /** Resource group to create the profile in. Changing it replaces it. */
  resourceGroup: string;
  /** Name of the profile. Generated when omitted. Changing it replaces it. */
  name?: string;
  /**
   * Tier: Premium adds Private Link origins and managed WAF rule sets.
   * Changing it replaces the profile. @default "Standard_AzureFrontDoor"
   */
  sku?: "Standard_AzureFrontDoor" | "Premium_AzureFrontDoor";
  /** Seconds to wait for an origin (16-240). @default 60 */
  originResponseTimeoutSeconds?: number;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface ProfileAttributes {
  /** Name of the profile. */
  name: string;
  /** ARM ID of the profile. */
  profileId: string;
  /**
   * Front Door ID: origins can require the `X-Azure-FDID` header to equal it
   * (App Service access restrictions take it), so only this profile reaches them.
   */
  frontDoorId: string;
  /** Resource group of the profile. */
  resourceGroup: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface Profile extends Resource<
  "Azure.FrontDoor.Profile",
  ProfileProps,
  ProfileAttributes,
  never,
  Providers
> {}

/**
 * An Azure Front Door Standard/Premium profile (`Microsoft.Cdn/profiles`):
 * a global CDN and layer 7 load balancer. Requests reach an
 * `Azure.FrontDoor.Endpoint`, and its `Azure.FrontDoor.Route`s send them to
 * `Azure.FrontDoor.OriginGroup`s. Billed per month (prorated) plus traffic.
 *
 * ### Fronting a Web App
 * **Example:** Front Door in front of App Service
 * ```typescript
 * const fd = yield* Azure.FrontDoor.Profile("cdn", { resourceGroup });
 * const endpoint = yield* Azure.FrontDoor.Endpoint("web", { resourceGroup, profile: fd.name });
 * const origins = yield* Azure.FrontDoor.OriginGroup("app", {
 *   resourceGroup,
 *   profile: fd.name,
 *   origins: [{ name: "app", hostName: app.defaultHostName }],
 *   healthProbe: { path: "/healthz" },
 * });
 * yield* Azure.FrontDoor.Route("all", {
 *   resourceGroup,
 *   profile: fd.name,
 *   endpoint: endpoint.name,
 *   originGroupId: origins.originGroupId,
 * });
 * // endpoint.url -> https://web-<hash>.z01.azurefd.net
 * ```
 *
 * @resource
 */
export const Profile = Resource<Profile>("Azure.FrontDoor.Profile");

const profileName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 90 });

const getProfile = (resourceGroup: string, name: string) =>
  Effect.flatMap(cdnClient, (client) =>
    orUndefinedIfNotFound(azure("profiles.get", () => client.profiles.get(resourceGroup, name))),
  );

const isFrontDoor = (p: SdkProfile) => (p.sku?.name ?? "").endsWith("AzureFrontDoor");

const profileAttrs = (resourceGroup: string, name: string, p: SdkProfile): ProfileAttributes => ({
  name,
  profileId: p.id!,
  frontDoorId: p.frontDoorId ?? "",
  resourceGroup,
  tags: userTags(p.tags),
});

export const ProfileProvider = () =>
  Provider.succeed(Profile, {
    stables: ["name", "profileId", "frontDoorId", "resourceGroup"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, ["sku"]);
    }),

    list: () =>
      listOwned(
        "Microsoft.Cdn/profiles",
        (r) => getProfile(r.resourceGroup, r.name).pipe(Effect.map((o) => o && profileAttrs(r.resourceGroup, r.name, o))),
        (r) => (r.sku?.name ?? "").endsWith("AzureFrontDoor"),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* profileName(id, olds.name));
      const observed = yield* getProfile(resourceGroup, name);
      if (observed === undefined || !isFrontDoor(observed)) return undefined;
      const attrs = profileAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Cdn");
      const client = yield* cdnClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* profileName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const originResponseTimeoutSeconds = news.originResponseTimeoutSeconds ?? 60;

      let observed = yield* getProfile(resourceGroup, name);
      if (observed === undefined) {
        observed = yield* azure("profiles.create", () =>
          client.profiles.create(resourceGroup, name, {
            location: "global",
            tags,
            sku: { name: news.sku ?? "Standard_AzureFrontDoor" },
            originResponseTimeoutSeconds,
          }),
        );
      } else if (
        tagsDiffer(observed.tags, tags) ||
        (observed.originResponseTimeoutSeconds ?? 60) !== originResponseTimeoutSeconds
      ) {
        observed = yield* azure("profiles.update", () =>
          client.profiles.update(resourceGroup, name, { tags, originResponseTimeoutSeconds }),
        );
      }
      return profileAttrs(resourceGroup, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* cdnClient;
      yield* ignoreNotFound(azure("profiles.delete", () => client.profiles.delete(output.resourceGroup, output.name)));
    }),
  });

// ---------------------------------------------------------------------------
// Endpoint

export interface EndpointProps {
  /** Resource group of the profile. Changing it replaces the endpoint. */
  resourceGroup: string;
  /** Name of the profile. Changing it replaces the endpoint. */
  profile: string;
  /** Name of the endpoint: the first label of its host name. Generated when omitted. Changing it replaces it. */
  name?: string;
  /** Serve traffic. @default true */
  enabled?: boolean;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface EndpointAttributes {
  /** Name of the endpoint. */
  name: string;
  /** ARM ID of the endpoint. */
  endpointId: string;
  /** Host name, e.g. `web-<hash>.z01.azurefd.net`. */
  hostName: string;
  /** `https://<hostName>`. */
  url: string;
  /** Name of the profile. */
  profile: string;
  /** Resource group of the profile. */
  resourceGroup: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface Endpoint extends Resource<
  "Azure.FrontDoor.Endpoint",
  EndpointProps,
  EndpointAttributes,
  never,
  Providers
> {}

/**
 * A Front Door endpoint (`Microsoft.Cdn/profiles/afdEndpoints`): a
 * `*.azurefd.net` host name that receives requests. See `Azure.FrontDoor.Profile`.
 *
 * @resource
 */
export const Endpoint = Resource<Endpoint>("Azure.FrontDoor.Endpoint");

const endpointName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 46, lowercase: true });

const getEndpoint = (resourceGroup: string, profile: string, name: string) =>
  Effect.flatMap(cdnClient, (client) =>
    orUndefinedIfNotFound(azure("afdEndpoints.get", () => client.afdEndpoints.get(resourceGroup, profile, name))),
  );

const endpointAttrs = (resourceGroup: string, profile: string, name: string, e: SdkEndpoint): EndpointAttributes => ({
  name,
  endpointId: e.id!,
  hostName: e.hostName ?? "",
  url: `https://${e.hostName ?? ""}`,
  profile,
  resourceGroup,
  tags: userTags(e.tags),
});

const retryBusy = retryWhile(hasCode(...busyCodes), { times: 18, spacing: "10 seconds" });

export const EndpointProvider = () =>
  Provider.succeed(Endpoint, {
    stables: ["name", "endpointId", "hostName", "url", "profile", "resourceGroup"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      const placed = armDiff(news, output, olds);
      if (placed !== undefined || output === undefined) return placed;
      const profile = (news as { profile?: unknown }).profile;
      if (profile !== undefined && (typeof profile !== "string" || !sameName(profile, output.profile)))
        return { action: "replace", deleteFirst: typeof (news as { name?: unknown }).name === "string" } as const;
      return undefined;
    }),

    list: () =>
      listOwned("Microsoft.Cdn/profiles/afdEndpoints", (r) =>
        getEndpoint(r.resourceGroup, r.parents[0]!, r.name).pipe(
          Effect.map((o) => o && endpointAttrs(r.resourceGroup, r.parents[0]!, r.name, o)),
        ),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const profile = output?.profile ?? olds.profile;
      const name = output?.name ?? (yield* endpointName(id, olds.name));
      const observed = yield* getEndpoint(resourceGroup, profile, name);
      if (observed === undefined) return undefined;
      const attrs = endpointAttrs(resourceGroup, profile, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* cdnClient;
      const { resourceGroup, profile } = news;
      const name = news.name ?? output?.name ?? (yield* endpointName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const enabledState = (news.enabled ?? true) ? "Enabled" : "Disabled";

      let observed = yield* getEndpoint(resourceGroup, profile, name);
      if (observed === undefined) {
        observed = yield* azure("afdEndpoints.create", () =>
          client.afdEndpoints.create(resourceGroup, profile, name, {
            location: "global",
            tags,
            enabledState,
            autoGeneratedDomainNameLabelScope: "TenantReuse",
          }),
        ).pipe(retryBusy);
      } else if (tagsDiffer(observed.tags, tags) || (observed.enabledState ?? "Enabled") !== enabledState) {
        observed = yield* azure("afdEndpoints.update", () =>
          client.afdEndpoints.update(resourceGroup, profile, name, { tags, enabledState }),
        ).pipe(retryBusy);
      }
      return endpointAttrs(resourceGroup, profile, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* cdnClient;
      yield* ignoreNotFound(
        azure("afdEndpoints.delete", () => client.afdEndpoints.delete(output.resourceGroup, output.profile, output.name)),
      ).pipe(retryBusy);
    }),
  });
