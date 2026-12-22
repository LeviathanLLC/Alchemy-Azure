import type { RedisResource, RedisUpdateParameters } from "@azure/arm-rediscache";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import {
  azure,
  desiredTags,
  ensureRegistered,
  hasCode,
  ignoreNotFound,
  isOwned,
  orUndefinedIfNotFound,
  physicalName,
  resolveLocation,
  retryWhile,
  tagsDiffer,
  userTags,
} from "../Arm.ts";
import { armDiff } from "../internal/Diff.ts";
import { listOwned } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { redisCacheClient } from "./Client.ts";

export interface RedisProps {
  /** Resource group to create the cache in. Changing it replaces the cache. */
  resourceGroup: string;
  /**
   * Globally unique cache name: 1-63 letters, digits and `-`. Generated when
   * omitted. Changing it replaces the cache.
   */
  name?: string;
  /**
   * Location of the cache. Changing it replaces the cache.
   * @default the resource group's location
   */
  location?: string;
  /**
   * Tier: `Basic` (single node, no SLA), `Standard` (replicated) or
   * `Premium`. Basic can be upgraded to Standard in place; Azure refuses
   * downgrades.
   * @default "Basic"
   */
  sku?: "Basic" | "Standard" | "Premium";
  /** Size: 0-6 (C0 = 250 MB ... C6 = 53 GB; P1-P5 on Premium). @default 0 (1 on Premium) */
  capacity?: number;
  /** Redis major version. Changing it upgrades the cache; Azure refuses downgrades. @default "6" */
  redisVersion?: string;
  /** Minimum TLS version clients must use. @default "1.2" */
  minimumTlsVersion?: "1.2";
  /** Also open the plain-text port 6379. @default false */
  enableNonSslPort?: boolean;
  /** Allow access from the public internet. @default "Enabled" */
  publicNetworkAccess?: "Enabled" | "Disabled";
  /** Accept Entra ID tokens (needs data access policies, managed outside this resource). Omitted: left as Azure has it. */
  entraAuthentication?: boolean;
  /** Reject access keys (with `entraAuthentication`). @default false */
  disableAccessKeyAuthentication?: boolean;
  /** `maxmemory-policy`, e.g. `"allkeys-lru"`. Omitted: Azure's default (`volatile-lru`). */
  maxmemoryPolicy?: string;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface RedisAttributes {
  /** Name of the cache. */
  name: string;
  /** Name of the cache (alias of `name`). */
  redisName: string;
  /** ARM ID of the cache. */
  redisId: string;
  /** Host name, e.g. `my-cache.redis.cache.windows.net`. */
  hostName: string;
  /** TLS port (6380). */
  sslPort: number;
  /** `host:sslPort`. */
  endpoint: string;
  /** Primary access key (empty with `disableAccessKeyAuthentication`). */
  primaryKey: Redacted.Redacted<string>;
  /** Resource group of the cache. */
  resourceGroup: string;
  /** Location of the cache. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface Redis extends Resource<"Azure.Cache.Redis", RedisProps, RedisAttributes, never, Providers> {}

/**
 * A classic Azure Cache for Redis (`Microsoft.Cache/redis`).
 *
 * Microsoft is retiring Azure Cache for Redis in favour of Azure Managed
 * Redis (`Azure.Cache.ManagedRedis`), and Azure now refuses to create new
 * caches in most subscriptions ("Azure Cache for Redis is retiring, create
 * Azure Managed Redis instance instead"). This resource is for managing and
 * adopting caches that already exist: pin `name` to the existing cache.
 * Creating or deleting a cache, where still allowed, takes 15-20 minutes.
 *
 * ### Creating a cache
 * **Example:** Manage an existing cache
 * ```typescript
 * const cache = yield* Azure.Cache.Redis("cache", {
 *   resourceGroup: "rg-legacy",
 *   name: "legacy-cache",
 * });
 * // cache.endpoint, cache.primaryKey
 * ```
 *
 * @resource
 */
export const Redis = Resource<Redis>("Azure.Cache.Redis");

const redisName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 63 });

const getCache = (resourceGroup: string, name: string) =>
  Effect.flatMap(redisCacheClient, (client) =>
    orUndefinedIfNotFound(azure("redis.get", () => client.redis.get(resourceGroup, name))),
  );

const empty = Redacted.make("");

const keyOf = (resourceGroup: string, name: string, cache: RedisResource) =>
  Effect.gen(function* () {
    if (cache.disableAccessKeyAuthentication) return empty;
    const client = yield* redisCacheClient;
    return yield* azure("redis.listKeys", () => client.redis.listKeys(resourceGroup, name)).pipe(
      Effect.map((k) => Redacted.make(k.primaryKey ?? "")),
      Effect.orElseSucceed(() => empty),
    );
  });

const toAttrs = (
  resourceGroup: string,
  name: string,
  cache: RedisResource,
  primaryKey: Redacted.Redacted<string>,
): RedisAttributes => {
  const hostName = cache.hostName ?? `${name}.redis.cache.windows.net`;
  const sslPort = cache.sslPort ?? 6380;
  return {
    name,
    redisName: name,
    redisId: cache.id!,
    hostName,
    sslPort,
    endpoint: `${hostName}:${sslPort}`,
    primaryKey,
    resourceGroup,
    location: cache.location ?? "",
    tags: userTags(cache.tags),
  };
};

/** A cache still provisioning or updating rejects changes ("busy processing a previous update"). */
const retryBusy = retryWhile(
  (e) => e.statusCode === 409 || hasCode("Conflict", "AnotherOperationInProgress")(e),
  { times: 60, spacing: "30 seconds" },
);

const sameMajor = (observed: string | undefined, desired: string) =>
  (observed ?? "").split(".")[0] === desired.split(".")[0];

export const RedisProvider = () =>
  Provider.succeed(Redis, {
    stables: ["name", "redisName", "redisId", "hostName", "sslPort", "endpoint", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds);
    }),

    list: () =>
      listOwned("Microsoft.Cache/redis", (r) =>
        Effect.gen(function* () {
          const cache = yield* getCache(r.resourceGroup, r.name);
          return cache && toAttrs(r.resourceGroup, r.name, cache, yield* keyOf(r.resourceGroup, r.name, cache));
        }),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* redisName(id, olds.name));
      const cache = yield* getCache(resourceGroup, name);
      if (cache === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, cache, yield* keyOf(resourceGroup, name, cache));
      return (yield* isOwned(id, cache.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Cache");
      const client = yield* redisCacheClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* redisName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const skuName = news.sku ?? "Basic";
      const sku = {
        name: skuName,
        family: skuName === "Premium" ? "P" : "C",
        capacity: news.capacity ?? (skuName === "Premium" ? 1 : 0),
      } as const;
      const redisVersion = news.redisVersion ?? "6";
      const minimumTlsVersion = news.minimumTlsVersion ?? "1.2";
      const enableNonSslPort = news.enableNonSslPort ?? false;
      const publicNetworkAccess = news.publicNetworkAccess ?? "Enabled";
      const disableAccessKeyAuthentication = news.disableAccessKeyAuthentication ?? false;
      const redisConfiguration = {
        ...(news.entraAuthentication !== undefined ? { aadEnabled: String(news.entraAuthentication) } : {}),
        ...(news.maxmemoryPolicy !== undefined ? { maxmemoryPolicy: news.maxmemoryPolicy } : {}),
      };

      let cache = yield* getCache(resourceGroup, name);
      if (cache === undefined) {
        const location = yield* resolveLocation(resourceGroup, news.location, output?.location);
        cache = yield* azure("redis.create", () =>
          client.redis.beginCreateAndWait(resourceGroup, name, {
            location,
            tags,
            sku,
            redisVersion,
            minimumTlsVersion,
            enableNonSslPort,
            publicNetworkAccess,
            disableAccessKeyAuthentication,
            ...(Object.keys(redisConfiguration).length > 0 ? { redisConfiguration } : {}),
          }),
        );
      } else {
        const update: RedisUpdateParameters = {};
        if (
          cache.sku.name !== sku.name ||
          cache.sku.family !== sku.family ||
          cache.sku.capacity !== sku.capacity
        )
          update.sku = sku;
        if (!sameMajor(cache.redisVersion, redisVersion)) update.redisVersion = redisVersion;
        if ((cache.minimumTlsVersion ?? "1.2") !== minimumTlsVersion) update.minimumTlsVersion = minimumTlsVersion;
        if ((cache.enableNonSslPort ?? false) !== enableNonSslPort) update.enableNonSslPort = enableNonSslPort;
        if (String(cache.publicNetworkAccess ?? "Enabled").toLowerCase() !== publicNetworkAccess.toLowerCase())
          update.publicNetworkAccess = publicNetworkAccess;
        if ((cache.disableAccessKeyAuthentication ?? false) !== disableAccessKeyAuthentication)
          update.disableAccessKeyAuthentication = disableAccessKeyAuthentication;
        const current = (cache.redisConfiguration ?? {}) as Record<string, unknown>;
        if (
          Object.entries(redisConfiguration).some(
            ([k, v]) => String(current[k] ?? "").toLowerCase() !== String(v).toLowerCase(),
          )
        )
          update.redisConfiguration = redisConfiguration;
        if (tagsDiffer(cache.tags, tags)) update.tags = tags;
        if (Object.keys(update).length > 0) {
          cache = yield* azure("redis.update", () =>
            client.redis.beginUpdateAndWait(resourceGroup, name, update),
          ).pipe(retryBusy);
        }
      }
      return toAttrs(resourceGroup, name, cache, yield* keyOf(resourceGroup, name, cache));
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* redisCacheClient;
      yield* ignoreNotFound(
        azure("redis.delete", () => client.redis.beginDeleteAndWait(output.resourceGroup, output.name)),
      ).pipe(retryBusy);
    }),
  });
