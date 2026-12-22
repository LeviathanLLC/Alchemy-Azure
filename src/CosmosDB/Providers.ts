import * as Layer from "effect/Layer";
import { CassandraKeyspace, CassandraKeyspaceProvider } from "./CassandraKeyspace.ts";
import { CassandraTable, CassandraTableProvider } from "./CassandraTable.ts";
import { DatabaseAccount, DatabaseAccountProvider } from "./DatabaseAccount.ts";
import { GremlinDatabase, GremlinDatabaseProvider } from "./GremlinDatabase.ts";
import { GremlinGraph, GremlinGraphProvider } from "./GremlinGraph.ts";
import { MongoCollection, MongoCollectionProvider } from "./MongoCollection.ts";
import { MongoDatabase, MongoDatabaseProvider } from "./MongoDatabase.ts";
import { SqlContainer, SqlContainerProvider } from "./SqlContainer.ts";
import { SqlDatabase, SqlDatabaseProvider } from "./SqlDatabase.ts";
import { SqlRoleAssignment, SqlRoleAssignmentProvider } from "./SqlRoleAssignment.ts";
import { Table, TableProvider } from "./Table.ts";

/** Resource classes of this service. */
export const resources = [
  DatabaseAccount,
  SqlDatabase,
  SqlContainer,
  SqlRoleAssignment,
  MongoDatabase,
  MongoCollection,
  Table,
  GremlinDatabase,
  GremlinGraph,
  CassandraKeyspace,
  CassandraTable,
] as const;

/** Provider layers of this service. */
export const layers = () =>
  Layer.mergeAll(
    DatabaseAccountProvider(),
    SqlDatabaseProvider(),
    SqlContainerProvider(),
    SqlRoleAssignmentProvider(),
    MongoDatabaseProvider(),
    MongoCollectionProvider(),
    TableProvider(),
    GremlinDatabaseProvider(),
    GremlinGraphProvider(),
    CassandraKeyspaceProvider(),
    CassandraTableProvider(),
  );
