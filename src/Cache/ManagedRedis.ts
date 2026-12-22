import type { Cluster, ClusterUpdate, Database, Persistence } from "@azure/arm-redisenterprisecache";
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
import { identityDiff } from "../internal/IdentityDiff.ts";
import { listOwned } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { redisEnterpriseClient } from "./Client.ts";

export type ManagedRedisSku =
  | "Balanced_B0"
  | "Balanced_B1"
  | "Balanced_B3"
  | "Balanced_B5"
  | "Balanced_B10"
  | "Balanced_B20"
  | "Balanced_B50"
  | "Balanced_B100"
  | "MemoryOptimized_M10"
  | "MemoryOptimized_M20"
  | "MemoryOptimized_M50"
  | "MemoryOptimized_M100"
  | "ComputeOptimized_X3"
  | "ComputeOptimized_X5"
  | "ComputeOptimized_X10"
  | "FlashOptimized_A250"
  | (string & {});

export interface ManagedRedisPersistence {
  /** Append-only file persistence: write every second or on every write. */
  aof?: "1s" | "always";
  /** Snapshot persistence interval. */
  rdb?: "1h" | "6h" | "12h";
}

export interface ManagedRedisModule {
  /** Module name: `RedisJSON`, `RediSearch`, `RedisBloom` or `RedisTimeSeries`. */
  name: "RedisJSON" | "RediSearch" | "RedisBloom" | "RedisTimeSeries" | (string & {});
  /** Module arguments, e.g. `"ERROR_RATE 0.01 INITIAL_SIZE 400"` for RedisBloom. */
  args?: string;
}

export interface ManagedRedisProps {
  /** Resource group to create the cache in. Changing it replaces the cache. */
  resourceGroup: string;
  /**
   * Cache name: letters, digits and `-`, unique in its region; together with
   * the region's display name (e.g. "East US 2") at most 62 characters.
   * Generated (40 characters at most) when omitted. Changing it replaces the cache.
   */
  name?: string;
  /**
   * Location of the cache. Changing it replaces the cache.
   * @default the resource group's location
   */
  location?: string;
  /**
   * Size and performance tier. Scaling up works in place; scaling down is
   * not supported by Azure.
   * @default "Balanced_B0"
   */
  sku?: ManagedRedisSku;
  /**
   * Replicate data for high availability (and an SLA). Turn it off only for
   * development: it halves the price.
   * @default "Enabled"
   */
  highAvailability?: "Enabled" | "Disabled";
  /** Minimum TLS version clients must use. @default "1.2" */
  minimumTlsVersion?: "1.2";
  /** Allow access from the public internet. @default "Enabled" */
  publicNetworkAccess?: "Enabled" | "Disabled";
  /** Give the cache a system-assigned identity (e.g. for customer-managed keys). @default false */
  systemAssignedIdentity?: boolean;
  /** TLS (`Encrypted`) or plain-text connections. @default "Encrypted" */
  clientProtocol?: "Encrypted" | "Plaintext";
  /** Database port. Changing it replaces the cache. @default 10000 */
  port?: number;
  /**
   * `OSSCluster` (cluster-aware clients, best throughput), `EnterpriseCluster`
   * (one endpoint, any client) or `NoCluster`. Changing it replaces the cache.
   * @default "OSSCluster"
   */
  clusteringPolicy?: "OSSCluster" | "EnterpriseCluster" | "NoCluster";
  /** Which keys to evict when memory is full. Changing it replaces the cache. @default "VolatileLRU" */
  evictionPolicy?:
    | "AllKeysLFU"
    | "AllKeysLRU"
    | "AllKeysRandom"
    | "VolatileLRU"
    | "VolatileLFU"
    | "VolatileTTL"
    | "VolatileRandom"
    | "NoEviction";
  /** Redis modules. Changing them replaces the cache. */
  modules?: ManagedRedisModule[];
  /** Data persistence. Omitted: none. */
  persistence?: ManagedRedisPersistence;
  /**
   * Accept access keys (`primaryKey`) as well as Entra ID. Off by default:
   * grant access with `Azure.Cache.AccessPolicyAssignment` instead.
   * @default false
   */
  accessKeysAuthentication?: boolean;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface ManagedRedisAttributes {
  /** Name of the cache. */
  name: string;
  /** Name of the cache (alias of `name`). */
  managedRedisName: string;
  /** ARM ID of the cache (the Redis Enterprise cluster). */
  managedRedisId: string;
  /** ARM ID of its database. */
  databaseId: string;
  /** Host name clients connect to, e.g. `my-cache.eastus2.redis.azure.net`. */
  hostName: string;
  /** Port clients connect to. */
  port: number;
  /** `host:port`. */
  endpoint: string;
  /** Primary access key (empty unless `accessKeysAuthentication` is on). */
  primaryKey: Redacted.Redacted<string>;
  /** Principal ID of the system-assigned identity, if enabled. */
  principalId: string | undefined;
  /** Resource group of the cache. */
  resourceGroup: string;
  /** Location of the cache. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface ManagedRedis extends Resource<
  "Azure.Cache.ManagedRedis",
  ManagedRedisProps,
  ManagedRedisAttributes,
  never,
  Providers
> {}

/**
 * An Azure Managed Redis cache: a `Microsoft.Cache/redisEnterprise` cluster
 * and its single `default` database, managed as one resource. The successor
 * to classic Azure Cache for Redis (`Azure.Cache.Redis`).
 *
 * Access keys are off by default: give apps access with Entra ID through
 * `Azure.Cache.AccessPolicyAssignment`. Creating a cache takes several
 * minutes.
 *
 * ### Creating a Managed Redis cache
 * **Example:** Development cache without replication, reachable by an app identity
 * ```typescript
 * const cache = yield* Azure.Cache.ManagedRedis("cache", {
 *   resourceGroup: group.resourceGroupName,
 *   highAvailability: "Disabled",
 * });
 * yield* Azure.Cache.AccessPolicyAssignment("app-cache", {
 *   resourceGroup: group.resourceGroupName,
 *   managedRedis: cache.managedRedisName,
 *   principalId: identity.principalId,
 * });
 * // connect with TLS to cache.endpoint, using an Entra token as the password
 * ```
 *
 * @resource
 */
export const ManagedRedis = Resource<ManagedRedis>("Azure.Cache.ManagedRedis");

const DATABASE = "default";

// Azure limits the name and the region's display name ("East US 2") to 62 characters together.
const cacheName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 40 });

const getCluster = (resourceGroup: string, name: string) =>
  Effect.flatMap(redisEnterpriseClient, (client) =>
    orUndefinedIfNotFound(azure("redisEnterprise.get", () => client.redisEnterprise.get(resourceGroup, name))),
  );

const getDatabase = (resourceGroup: string, name: string) =>
  Effect.flatMap(redisEnterpriseClient, (client) =>
    orUndefinedIfNotFound(azure("databases.get", () => client.databases.get(resourceGroup, name, DATABASE))),
  );

const empty = Redacted.make("");

const keyOf = (resourceGroup: string, name: string, database: Database | undefined) =>
  Effect.gen(function* () {
    if (database === undefined || database.accessKeysAuthentication !== "Enabled") return empty;
    const client = yield* redisEnterpriseClient;
    return yield* azure("databases.listKeys", () => client.databases.listKeys(resourceGroup, name, DATABASE)).pipe(
      Effect.map((k) => Redacted.make(k.primaryKey ?? "")),
      Effect.orElseSucceed(() => empty),
    );
  });

const toAttrs = (
  resourceGroup: string,
  name: string,
  cluster: Cluster,
  database: Database | undefined,
  primaryKey: Redacted.Redacted<string>,
): ManagedRedisAttributes => {
  const hostName = cluster.hostName ?? "";
  const port = database?.port ?? 10000;
  return {
    name,
    managedRedisName: name,
    managedRedisId: cluster.id!,
    databaseId: database?.id ?? `${cluster.id}/databases/${DATABASE}`,
    hostName,
    port,
    endpoint: `${hostName}:${port}`,
    primaryKey,
    principalId: cluster.identity?.principalId,
    resourceGroup,
    location: cluster.location ?? "",
    tags: userTags(cluster.tags),
  };
};

const desiredPersistence = (p: ManagedRedisPersistence | undefined): Persistence => ({
  aofEnabled: p?.aof !== undefined,
  rdbEnabled: p?.rdb !== undefined,
  ...(p?.aof ? { aofFrequency: p.aof } : {}),
  ...(p?.rdb ? { rdbFrequency: p.rdb } : {}),
});

const persistenceView = (p: Persistence | undefined) =>
  [p?.aofEnabled ? `aof:${p.aofFrequency ?? ""}` : "", p?.rdbEnabled ? `rdb:${p.rdbFrequency ?? ""}` : ""].join("|");

const hasSystemIdentity = (c: Cluster) => String(c.identity?.type ?? "").includes("SystemAssigned");

/** A cluster or database still working on an earlier change rejects writes for a while. */
const retryBusy = retryWhile(
  (e) => e.statusCode === 409 || hasCode("Conflict", "AnotherOperationInProgress", "ResourceBusy")(e),
  { times: 30, spacing: "20 seconds" },
);

const STABLES: Array<keyof ManagedRedisAttributes> = [
  "name",
  "managedRedisName",
  "managedRedisId",
  "databaseId",
  "hostName",
  "port",
  "endpoint",
  "resourceGroup",
  "location",
];

export const ManagedRedisProvider = () =>
  Provider.succeed(ManagedRedis, {
    stables: STABLES,

    diff: Effect.fn(function* ({ news, olds, output }) {
      const replace = armDiff(news, output, olds, ["port", "clusteringPolicy", "evictionPolicy", "modules"]);
      return replace ?? (output === undefined ? undefined : identityDiff(news, olds, STABLES));
    }),

    list: () =>
      listOwned("Microsoft.Cache/redisEnterprise", (r) =>
        Effect.gen(function* () {
          const cluster = yield* getCluster(r.resourceGroup, r.name);
          if (cluster === undefined) return undefined;
          const database = yield* getDatabase(r.resourceGroup, r.name);
          return toAttrs(r.resourceGroup, r.name, cluster, database, yield* keyOf(r.resourceGroup, r.name, database));
        }),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* cacheName(id, olds.name));
      const cluster = yield* getCluster(resourceGroup, name);
      if (cluster === undefined) return undefined;
      const database = yield* getDatabase(resourceGroup, name);
      const attrs = toAttrs(resourceGroup, name, cluster, database, yield* keyOf(resourceGroup, name, database));
      return (yield* isOwned(id, cluster.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Cache");
      const client = yield* redisEnterpriseClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* cacheName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const sku = news.sku ?? "Balanced_B0";
      const highAvailability = news.highAvailability ?? "Enabled";
      const minimumTlsVersion = news.minimumTlsVersion ?? "1.2";
      const publicNetworkAccess = news.publicNetworkAccess ?? "Enabled";
      const identity = news.systemAssignedIdentity ?? false;

      let cluster = yield* getCluster(resourceGroup, name);
      if (cluster === undefined) {
        const location = yield* resolveLocation(resourceGroup, news.location, output?.location);
        cluster = yield* azure("redisEnterprise.create", () =>
          client.redisEnterprise.create(resourceGroup, name, {
            location,
            tags,
            sku: { name: sku },
            highAvailability,
            minimumTlsVersion,
            publicNetworkAccess,
            ...(identity ? { identity: { type: "SystemAssigned" } } : {}),
          }),
        );
      } else {
        const update: ClusterUpdate = {};
        if (cluster.sku.name !== sku) update.sku = { name: sku };
        if ((cluster.highAvailability ?? "Enabled") !== highAvailability) update.highAvailability = highAvailability;
        if ((cluster.minimumTlsVersion ?? "1.2") !== minimumTlsVersion) update.minimumTlsVersion = minimumTlsVersion;
        if (String(cluster.publicNetworkAccess ?? "Enabled").toLowerCase() !== publicNetworkAccess.toLowerCase())
          update.publicNetworkAccess = publicNetworkAccess;
        if (hasSystemIdentity(cluster) !== identity) update.identity = { type: identity ? "SystemAssigned" : "None" };
        if (tagsDiffer(cluster.tags, tags)) update.tags = tags;
        if (Object.keys(update).length > 0) {
          cluster = yield* azure("redisEnterprise.update", () =>
            client.redisEnterprise.update(resourceGroup, name, update),
          ).pipe(retryBusy);
        }
      }

      const clientProtocol = news.clientProtocol ?? "Encrypted";
      const persistence = desiredPersistence(news.persistence);
      const accessKeysAuthentication = news.accessKeysAuthentication ? "Enabled" : "Disabled";
      let database = yield* getDatabase(resourceGroup, name);
      if (database === undefined) {
        database = yield* azure("databases.create", () =>
          client.databases.create(resourceGroup, name, DATABASE, {
            clientProtocol,
            port: news.port ?? 10000,
            clusteringPolicy: news.clusteringPolicy ?? "OSSCluster",
            evictionPolicy: news.evictionPolicy ?? "VolatileLRU",
            persistence,
            modules: news.modules?.map((m) => ({ name: m.name, ...(m.args ? { args: m.args } : {}) })) ?? [],
            accessKeysAuthentication,
          }),
        ).pipe(retryBusy);
      } else if (
        (database.clientProtocol ?? "Encrypted") !== clientProtocol ||
        persistenceView(database.persistence) !== persistenceView(persistence) ||
        (database.accessKeysAuthentication ?? "Disabled") !== accessKeysAuthentication
      ) {
        database = yield* azure("databases.update", () =>
          client.databases.update(resourceGroup, name, DATABASE, {
            clientProtocol,
            persistence,
            accessKeysAuthentication,
          }),
        ).pipe(retryBusy);
      }

      return toAttrs(resourceGroup, name, cluster, database, yield* keyOf(resourceGroup, name, database));
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* redisEnterpriseClient;
      // Deleting the cluster deletes its database.
      yield* ignoreNotFound(
        azure("redisEnterprise.delete", () => client.redisEnterprise.delete(output.resourceGroup, output.name)),
      ).pipe(retryBusy);
    }),
  });
