import type { AFDOrigin, AFDOriginGroup } from "@azure/arm-cdn";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, hasCode, ignoreNotFound, orUndefinedIfNotFound, physicalName, retryWhile, sameName } from "../Arm.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { busyCodes, cdnClient } from "./Client.ts";

export interface OriginProps {
  /** Unique name of the origin in the group. */
  name: string;
  /** Host name or IP of the origin, e.g. a web app's `defaultHostName`. */
  hostName: string;
  /** Host header sent to the origin. @default `hostName` (what App Service and storage expect) */
  originHostHeader?: string;
  /** @default 80 */
  httpPort?: number;
  /** @default 443 */
  httpsPort?: number;
  /** Lower is preferred; higher priorities are failover. @default 1 */
  priority?: number;
  /** Share of traffic among origins with the same priority (1-1000). @default 1000 */
  weight?: number;
  /** @default true */
  enabled?: boolean;
  /** Check the origin's certificate name. @default true */
  enforceCertificateNameCheck?: boolean;
}

export interface OriginGroupProps {
  /** Resource group of the profile. Changing it replaces the group. */
  resourceGroup: string;
  /** Name of the profile. Changing it replaces the group. */
  profile: string;
  /** Name of the group. Generated when omitted. Changing it replaces it. */
  name?: string;
  /** Origins. The group owns the full list. */
  origins: OriginProps[];
  /** Health probe, or `false` for none (fine with one origin). @default HEAD / over HTTPS every 100 s */
  healthProbe?:
    | false
    | { path?: string; protocol?: "Http" | "Https"; requestType?: "HEAD" | "GET"; intervalInSeconds?: number };
  /** Sticky sessions (a cookie pins a client to an origin). @default false */
  sessionAffinity?: boolean;
}

export interface OriginGroupAttributes {
  /** Name of the group. */
  name: string;
  /** ARM ID of the group: a route's `originGroupId`. */
  originGroupId: string;
  /** Name of the profile. */
  profile: string;
  /** Resource group of the profile. */
  resourceGroup: string;
}

export interface OriginGroup extends Resource<
  "Azure.FrontDoor.OriginGroup",
  OriginGroupProps,
  OriginGroupAttributes,
  never,
  Providers
> {}

/**
 * A Front Door origin group with its origins
 * (`Microsoft.Cdn/profiles/originGroups` and `.../origins`): the backends a
 * route sends requests to, with health probing and load balancing. See
 * `Azure.FrontDoor.Profile`.
 *
 * @resource
 */
export const OriginGroup = Resource<OriginGroup>("Azure.FrontDoor.OriginGroup");

const groupName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 90 });

const getGroup = (resourceGroup: string, profile: string, name: string) =>
  Effect.flatMap(cdnClient, (client) =>
    orUndefinedIfNotFound(azure("afdOriginGroups.get", () => client.afdOriginGroups.get(resourceGroup, profile, name))),
  );

const retryBusy = retryWhile(hasCode(...busyCodes), { times: 18, spacing: "10 seconds" });

const all = async <T>(it: AsyncIterable<T>) => {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
};

const desiredGroup = (news: OriginGroupProps): AFDOriginGroup => ({
  loadBalancingSettings: { sampleSize: 4, successfulSamplesRequired: 3, additionalLatencyInMilliseconds: 50 },
  healthProbeSettings:
    news.healthProbe === false
      ? undefined
      : {
          probePath: news.healthProbe?.path ?? "/",
          probeProtocol: news.healthProbe?.protocol ?? "Https",
          probeRequestType: news.healthProbe?.requestType ?? "HEAD",
          probeIntervalInSeconds: news.healthProbe?.intervalInSeconds ?? 100,
        },
  sessionAffinityState: news.sessionAffinity ? "Enabled" : "Disabled",
});

const groupView = (g: AFDOriginGroup) =>
  JSON.stringify({
    probe: g.healthProbeSettings
      ? {
          path: g.healthProbeSettings.probePath ?? "/",
          protocol: g.healthProbeSettings.probeProtocol,
          type: g.healthProbeSettings.probeRequestType,
          interval: g.healthProbeSettings.probeIntervalInSeconds,
        }
      : null,
    affinity: g.sessionAffinityState ?? "Disabled",
  });

const desiredOrigin = (o: OriginProps): AFDOrigin => ({
  hostName: o.hostName,
  originHostHeader: o.originHostHeader ?? o.hostName,
  httpPort: o.httpPort ?? 80,
  httpsPort: o.httpsPort ?? 443,
  priority: o.priority ?? 1,
  weight: o.weight ?? 1000,
  enabledState: (o.enabled ?? true) ? "Enabled" : "Disabled",
  enforceCertificateNameCheck: o.enforceCertificateNameCheck ?? true,
});

const originView = (o: AFDOrigin) =>
  JSON.stringify({
    host: (o.hostName ?? "").toLowerCase(),
    header: (o.originHostHeader ?? "").toLowerCase(),
    http: o.httpPort,
    https: o.httpsPort,
    priority: o.priority,
    weight: o.weight,
    enabled: o.enabledState ?? "Enabled",
    certCheck: o.enforceCertificateNameCheck ?? true,
  });

const toAttrs = (resourceGroup: string, profile: string, name: string, g: AFDOriginGroup): OriginGroupAttributes => ({
  name,
  originGroupId: g.id!,
  profile,
  resourceGroup,
});

export const OriginGroupProvider = () =>
  Provider.succeed(OriginGroup, {
    stables: ["name", "originGroupId", "profile", "resourceGroup"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      for (const [key, current] of [
        ["name", output.name],
        ["profile", output.profile],
        ["resourceGroup", output.resourceGroup],
      ] as const) {
        if (n[key] === undefined) continue;
        if (typeof n[key] !== "string" || !sameName(n[key] as string, current))
          return { action: "replace", deleteFirst: typeof n.name === "string" } as const;
      }
      return undefined;
    }),

    // Not an ARM-tracked resource: deleted with its profile.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const profile = output?.profile ?? olds.profile;
      const name = output?.name ?? (yield* groupName(id, olds.name));
      const observed = yield* getGroup(resourceGroup, profile, name);
      return observed === undefined ? undefined : toAttrs(resourceGroup, profile, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* cdnClient;
      const { resourceGroup, profile } = news;
      const name = news.name ?? output?.name ?? (yield* groupName(id, undefined));
      const desired = desiredGroup(news);

      let observed = yield* getGroup(resourceGroup, profile, name);
      if (observed === undefined || groupView(observed) !== groupView(desired)) {
        observed = yield* azure("afdOriginGroups.create", () =>
          client.afdOriginGroups.create(resourceGroup, profile, name, desired),
        ).pipe(retryBusy);
      }

      // Origins: upsert the desired, delete the rest.
      const existing = yield* azure("afdOrigins.listByOriginGroup", () =>
        all(client.afdOrigins.listByOriginGroup(resourceGroup, profile, name)),
      );
      for (const origin of news.origins) {
        const want = desiredOrigin(origin);
        const current = existing.find((o) => sameName(o.name, origin.name));
        if (current === undefined || originView(current) !== originView(want)) {
          yield* azure("afdOrigins.create", () =>
            client.afdOrigins.create(resourceGroup, profile, name, origin.name, want),
          ).pipe(retryBusy);
        }
      }
      for (const stale of existing.filter((o) => !news.origins.some((d) => sameName(d.name, o.name)))) {
        yield* ignoreNotFound(
          azure("afdOrigins.delete", () => client.afdOrigins.delete(resourceGroup, profile, name, stale.name!)),
        ).pipe(retryBusy);
      }
      return toAttrs(resourceGroup, profile, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* cdnClient;
      // Routes using the group must go first; they're deleted before it (they depend on it).
      yield* ignoreNotFound(
        azure("afdOriginGroups.delete", () =>
          client.afdOriginGroups.delete(output.resourceGroup, output.profile, output.name),
        ),
      ).pipe(retryBusy);
    }),
  });
