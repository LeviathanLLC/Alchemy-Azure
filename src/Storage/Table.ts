import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, orUndefinedIfNotFound, physicalName } from "../Arm.ts";
import { storageClient } from "../Clients.ts";
import type { Providers } from "../Providers.ts";
import { listNone } from "../internal/List.ts";
import { placementChanged } from "./internal/Child.ts";

export interface TableProps {
  /** Resource group of the storage account. Changing it replaces the table. */
  resourceGroup: string;
  /** Name of the storage account. Changing it replaces the table. */
  storageAccount: string;
  /**
   * Table name: 3-63 letters and digits, starting with a letter. Generated
   * when omitted. Changing it replaces the table.
   */
  name?: string;
}

export interface TableAttributes {
  /** Name of the table. */
  name: string;
  /** Name of the table (alias of `name`). */
  tableName: string;
  /** ARM ID of the table: use it as a role-assignment scope (`StorageTableDataContributor`). */
  tableId: string;
  /** Resource group of the storage account. */
  resourceGroup: string;
  /** Name of the storage account. */
  storageAccount: string;
}

export interface Table extends Resource<
  "Azure.Storage.Table",
  TableProps,
  TableAttributes,
  never,
  Providers
> {}

/**
 * A table in a storage account (Azure Table Storage).
 *
 * Tables carry no tags, so an existing table with the same name is adopted
 * silently. Deleting a table deletes its entities.
 *
 * ### Creating a Table
 * **Example:** Table for app state
 * ```typescript
 * const sessions = yield* Azure.Storage.Table("sessions", {
 *   resourceGroup: account.resourceGroup,
 *   storageAccount: account.storageAccountName,
 * });
 * ```
 *
 * @resource
 */
export const Table = Resource<Table>("Azure.Storage.Table");

const tableName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 63, lowercase: true, alphanumeric: true });

const getTable = (resourceGroup: string, account: string, name: string) =>
  Effect.flatMap(storageClient, (client) =>
    orUndefinedIfNotFound(azure("table.get", () => client.table.get(resourceGroup, account, name))),
  );

const toAttrs = (resourceGroup: string, account: string, name: string, tableId: string): TableAttributes => ({
  name,
  tableName: name,
  tableId,
  resourceGroup,
  storageAccount: account,
});

export const TableProvider = () =>
  Provider.succeed(Table, {
    stables: ["name", "tableName", "tableId", "resourceGroup", "storageAccount"],

    diff: Effect.fn(function* ({ news, output }) {
      return output === undefined ? undefined : placementChanged(news, output);
    }),

    // Untagged child resource: deleted with its parent, nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const account = output?.storageAccount ?? olds.storageAccount;
      const name = output?.name ?? (yield* tableName(id, olds.name));
      const observed = yield* getTable(resourceGroup, account, name);
      return observed === undefined ? undefined : toAttrs(resourceGroup, account, name, observed.id!);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* storageClient;
      const { resourceGroup, storageAccount } = news;
      const name = news.name ?? output?.name ?? (yield* tableName(id, undefined));
      // A table has no settings of its own: existing means in sync.
      const observed =
        (yield* getTable(resourceGroup, storageAccount, name)) ??
        (yield* azure("table.create", () => client.table.create(resourceGroup, storageAccount, name)));
      return toAttrs(resourceGroup, storageAccount, name, observed.id!);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* storageClient;
      yield* ignoreNotFound(
        azure("table.delete", () => client.table.delete(output.resourceGroup, output.storageAccount, output.name)),
      );
    }),
  });
