import type { Database as SdkDatabase } from "@azure/arm-mysql-flexible";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, orUndefinedIfNotFound, physicalName } from "../Arm.ts";
import type { Providers } from "../Providers.ts";
import { childDiff } from "../Sql/internal.ts";
import { mysqlClient } from "./Client.ts";
import { listNone } from "../internal/List.ts";

export interface DatabaseProps {
  /** Resource group of the server. Changing it replaces the database. */
  resourceGroup: string;
  /** Name of the server (`server.serverName`). Changing it replaces the database. */
  server: string;
  /**
   * Database name (1-64 letters, digits and `_`). Generated when omitted.
   * Changing it replaces the database.
   */
  name?: string;
  /** Character set. Changing it replaces the database. @default "utf8mb4" */
  charset?: string;
  /** Collation. Changing it replaces the database. @default "utf8mb4_0900_ai_ci" */
  collation?: string;
}

export interface DatabaseAttributes {
  /** Name of the database. */
  name: string;
  /** Name of the database (alias of `name`). */
  databaseName: string;
  /** ARM ID of the database. */
  databaseId: string;
  /** Resource group of the server. */
  resourceGroup: string;
  /** Name of the server. */
  server: string;
  /** Character set. */
  charset: string;
  /** Collation. */
  collation: string;
}

export interface Database extends Resource<
  "Azure.MySQL.Database",
  DatabaseProps,
  DatabaseAttributes,
  never,
  Providers
> {}

/**
 * A database on a MySQL flexible server
 * (`Microsoft.DBforMySQL/flexibleServers/databases`). Its charset and
 * collation are fixed here: changing either replaces the database, and
 * deleting it deletes its data.
 *
 * ### Creating a Database
 * **Example:** utf8mb4 database
 * ```typescript
 * const db = yield* Azure.MySQL.Database("app", {
 *   resourceGroup: mysql.resourceGroup,
 *   server: mysql.serverName,
 *   name: "app",
 * });
 * ```
 *
 * @resource
 */
export const Database = Resource<Database>("Azure.MySQL.Database");

/** MySQL identifiers: letters, digits and `_`, at most 64 characters. */
const databaseName = (id: string, name: string | undefined) =>
  name !== undefined
    ? Effect.succeed(name)
    : Effect.map(physicalName(id, undefined, { maxLength: 64, lowercase: true }), (n) => n.replaceAll("-", "_"));

const getDatabase = (resourceGroup: string, server: string, name: string) =>
  Effect.flatMap(mysqlClient, (client) =>
    orUndefinedIfNotFound(azure("databases.get", () => client.databases.get(resourceGroup, server, name))),
  );

const toAttrs = (resourceGroup: string, server: string, name: string, db: SdkDatabase): DatabaseAttributes => ({
  name,
  databaseName: name,
  databaseId: db.id!,
  resourceGroup,
  server,
  charset: db.charset ?? "",
  collation: db.collation ?? "",
});

export const DatabaseProvider = () =>
  Provider.succeed(Database, {
    stables: ["name", "databaseName", "databaseId", "resourceGroup", "server", "charset", "collation"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return childDiff(news, olds, output, ["name", "resourceGroup", "server"], ["charset", "collation"]);
    }),

    // Untagged child resource: deleted with its parent, nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const server = output?.server ?? olds.server;
      const name = output?.name ?? (yield* databaseName(id, olds.name));
      const observed = yield* getDatabase(resourceGroup, server, name);
      return observed === undefined ? undefined : toAttrs(resourceGroup, server, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* mysqlClient;
      const { resourceGroup, server } = news;
      const name = news.name ?? output?.name ?? (yield* databaseName(id, undefined));
      // Nothing on a database is mutable here: create it if missing, else adopt it as is.
      const observed = yield* getDatabase(resourceGroup, server, name);
      if (observed !== undefined) return toAttrs(resourceGroup, server, name, observed);
      const created = yield* azure("databases.createOrUpdate", () =>
        client.databases.beginCreateOrUpdateAndWait(resourceGroup, server, name, {
          charset: news.charset ?? "utf8mb4",
          collation: news.collation ?? "utf8mb4_0900_ai_ci",
        }),
      );
      return toAttrs(resourceGroup, server, name, created);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* mysqlClient;
      yield* ignoreNotFound(
        azure("databases.delete", () =>
          client.databases.beginDeleteAndWait(output.resourceGroup, output.server, output.name),
        ),
      );
    }),
  });
