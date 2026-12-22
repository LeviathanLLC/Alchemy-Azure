import type { Database as SdkDatabase, DatabaseUpdate } from "@azure/arm-sql";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import {
  azure,
  desiredTags,
  ignoreNotFound,
  isOwned,
  orUndefinedIfNotFound,
  physicalName,
  tagsDiffer,
  userTags,
} from "../Arm.ts";
import type { Providers } from "../Providers.ts";
import { sqlClient } from "./Client.ts";
import { childDiff } from "./internal.ts";
import { listOwned } from "../internal/List.ts";

export interface DatabaseProps {
  /** Resource group of the server. Changing it replaces the database. */
  resourceGroup: string;
  /** Name of the server (`server.serverName`). Changing it replaces the database. */
  server: string;
  /** Database name (1-128 characters). Generated when omitted. Changing it replaces the database. */
  name?: string;
  /**
   * Service objective, e.g. `GP_S_Gen5_1` (General Purpose serverless, 1
   * vCore max), `Basic`, `S0`, `GP_Gen5_2`, `HS_Gen5_2`. Changes scale the
   * database in place.
   * @default "GP_S_Gen5_1" — serverless, pauses when idle so an idle dev
   * database costs only storage
   */
  sku?: string;
  /** Maximum size in bytes. @default the SKU's default (32 GB for GP_S_Gen5_1) */
  maxSizeBytes?: number;
  /**
   * Minutes of inactivity before a serverless database pauses; `-1`
   * disables auto-pause. Serverless SKUs (`*_S_*`) only.
   * @default 60
   */
  autoPauseDelay?: number;
  /** Minimum vCores of a serverless database. Serverless SKUs only. @default 0.5 */
  minCapacity?: number;
  /** Collation. Changing it replaces the database. @default "SQL_Latin1_General_CP1_CI_AS" */
  collation?: string;
  /**
   * Use the subscription's free Azure SQL offer (General Purpose serverless
   * only, a limited number of databases per subscription).
   * @default false
   */
  useFreeLimit?: boolean;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface DatabaseAttributes {
  /** Name of the database. */
  name: string;
  /** Name of the database (alias of `name`). */
  databaseName: string;
  /** ARM ID of the database: use it as a role-assignment scope. */
  databaseId: string;
  /** Resource group of the server. */
  resourceGroup: string;
  /** Name of the server. */
  server: string;
  /** Location of the database (always its server's). */
  location: string;
  /** Current service objective. */
  sku: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface Database extends Resource<
  "Azure.Sql.Database",
  DatabaseProps,
  DatabaseAttributes,
  never,
  Providers
> {}

/**
 * An Azure SQL database (`Microsoft.Sql/servers/databases`). Serverless
 * General Purpose (`GP_S_Gen5_1`) with a 60-minute auto-pause by default.
 * Deleting it deletes its data.
 *
 * Connect to `<server.fullyQualifiedDomainName>,1433` with the database's
 * name, preferably with a managed identity
 * (`Authentication=Active Directory Default`).
 *
 * ### Creating a Database
 * **Example:** Serverless database
 * ```typescript
 * const db = yield* Azure.Sql.Database("app", {
 *   resourceGroup: sql.resourceGroup,
 *   server: sql.serverName,
 * });
 * ```
 *
 * **Example:** Always-on Standard S0
 * ```typescript
 * const db = yield* Azure.Sql.Database("reports", {
 *   resourceGroup: sql.resourceGroup,
 *   server: sql.serverName,
 *   sku: "S0",
 * });
 * ```
 *
 * @resource
 */
export const Database = Resource<Database>("Azure.Sql.Database");

const databaseName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 128 });

const getDatabase = (resourceGroup: string, server: string, name: string) =>
  Effect.flatMap(sqlClient, (client) =>
    orUndefinedIfNotFound(azure("databases.get", () => client.databases.get(resourceGroup, server, name))),
  );

const getServerLocation = (resourceGroup: string, server: string) =>
  Effect.flatMap(sqlClient, (client) =>
    azure("servers.get", () => client.servers.get(resourceGroup, server)).pipe(Effect.map((s) => s.location)),
  );

/** Serverless service objectives contain `_S_` (e.g. `GP_S_Gen5_1`). */
export const isServerlessSku = (sku: string) => /_S_/i.test(sku);

/**
 * The full service objective of an observed database. Azure reports vCore
 * SKUs split up (`GP_S_Gen5_1` comes back as name `GP_S_Gen5`, capacity 1)
 * and DTU SKUs whole (`S0`, `Basic`).
 */
export const observedSkuName = (sku: { name?: string; family?: string; capacity?: number } | undefined) => {
  const name = sku?.name ?? "";
  return sku?.family && sku.capacity !== undefined && !/_\d+$/.test(name) ? `${name}_${sku.capacity}` : name;
};

/** The database's service objective (`S0`, `GP_S_Gen5_1`), as `sku` props name it. */
const serviceObjective = (db: {
  currentServiceObjectiveName?: string;
  sku?: { name?: string; family?: string; capacity?: number };
}) => db.currentServiceObjectiveName || observedSkuName(db.sku);

const toAttrs = (resourceGroup: string, server: string, name: string, db: SdkDatabase): DatabaseAttributes => ({
  name,
  databaseName: name,
  databaseId: db.id!,
  resourceGroup,
  server,
  location: db.location,
  sku: serviceObjective(db),
  tags: userTags(db.tags),
});

export const DatabaseProvider = () =>
  Provider.succeed(Database, {
    stables: ["name", "databaseName", "databaseId", "resourceGroup", "server", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return childDiff(news, olds, output, ["name", "resourceGroup", "server"], ["collation"]);
    }),

    list: () =>
      listOwned(
        "Microsoft.Sql/servers/databases",
        (r) =>
          getDatabase(r.resourceGroup, r.parents[0]!, r.name).pipe(
            Effect.map((o) => o && toAttrs(r.resourceGroup, r.parents[0]!, r.name, o)),
          )
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const server = output?.server ?? olds.server;
      const name = output?.name ?? (yield* databaseName(id, olds.name));
      const observed = yield* getDatabase(resourceGroup, server, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, server, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* sqlClient;
      const { resourceGroup, server } = news;
      const name = news.name ?? output?.name ?? (yield* databaseName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const sku = news.sku ?? "GP_S_Gen5_1";
      const serverless = isServerlessSku(sku);
      const autoPauseDelay = serverless ? (news.autoPauseDelay ?? 60) : undefined;
      const minCapacity = serverless ? (news.minCapacity ?? 0.5) : undefined;

      let observed = yield* getDatabase(resourceGroup, server, name);
      if (observed === undefined) {
        // A database always lives in its server's location.
        const location = output?.location ?? (yield* getServerLocation(resourceGroup, server));
        observed = yield* azure("databases.createOrUpdate", () =>
          client.databases.createOrUpdate(resourceGroup, server, name, {
            location,
            tags,
            sku: { name: sku },
            collation: news.collation ?? "SQL_Latin1_General_CP1_CI_AS",
            maxSizeBytes: news.maxSizeBytes,
            autoPauseDelay,
            minCapacity,
            useFreeLimit: news.useFreeLimit,
          }),
        );
        return toAttrs(resourceGroup, server, name, observed);
      }

      // Sync scale settings and tags against observed state.
      const patch: DatabaseUpdate = {};
      if (serviceObjective(observed).toLowerCase() !== sku.toLowerCase()) patch.sku = { name: sku };
      if (news.maxSizeBytes !== undefined && observed.maxSizeBytes !== news.maxSizeBytes)
        patch.maxSizeBytes = news.maxSizeBytes;
      if (autoPauseDelay !== undefined && observed.autoPauseDelay !== autoPauseDelay)
        patch.autoPauseDelay = autoPauseDelay;
      if (minCapacity !== undefined && observed.minCapacity !== minCapacity) patch.minCapacity = minCapacity;
      if (news.useFreeLimit !== undefined && (observed.useFreeLimit ?? false) !== news.useFreeLimit)
        patch.useFreeLimit = news.useFreeLimit;
      if (tagsDiffer(observed.tags, tags)) patch.tags = tags;
      if (Object.keys(patch).length > 0) {
        observed = yield* azure("databases.update", () => client.databases.update(resourceGroup, server, name, patch));
      }
      return toAttrs(resourceGroup, server, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* sqlClient;
      yield* ignoreNotFound(
        azure("databases.delete", () => client.databases.delete(output.resourceGroup, output.server, output.name)),
      );
    }),
  });
