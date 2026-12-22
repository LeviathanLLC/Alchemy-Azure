import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, hasCode, ignoreNotFound, orUndefinedIfNotFound, retryWhile } from "../Arm.ts";
import { assignmentName } from "../Authorization/RoleAssignment.ts";
import { cosmosClient } from "../Clients.ts";
import { azureEnvironment } from "../Environment.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";

/** Cosmos DB's built-in data-plane roles (Cosmos RBAC, separate from Azure RBAC). */
export const CosmosDataRole = {
  /** Read items, run queries, read the change feed. */
  DataReader: "00000000-0000-0000-0000-000000000001",
  /** Everything a reader can, plus create, replace and delete items. */
  DataContributor: "00000000-0000-0000-0000-000000000002",
} as const;

export interface SqlRoleAssignmentProps {
  /** Resource group of the account. Changing it replaces the assignment. */
  resourceGroup: string;
  /** Name of the Cosmos DB account. Changing it replaces the assignment. */
  account: string;
  /** Object ID of the user, group or managed identity. Changing it replaces the assignment. */
  principalId: string;
  /** A `CosmosDataRole` ID, or a custom role definition's ARM ID. @default CosmosDataRole.DataContributor */
  roleDefinitionId?: string;
  /**
   * What the role applies to, relative to the account: `"/"` (all), `"/dbs/<db>"`
   * or `"/dbs/<db>/colls/<container>"`. @default "/"
   */
  scope?: string;
}

export interface SqlRoleAssignmentAttributes {
  /** Assignment GUID. */
  name: string;
  /** ARM ID of the assignment. */
  roleAssignmentId: string;
  /** Resource group of the account. */
  resourceGroup: string;
  /** Name of the account. */
  account: string;
}

export interface SqlRoleAssignment extends Resource<
  "Azure.CosmosDB.SqlRoleAssignment",
  SqlRoleAssignmentProps,
  SqlRoleAssignmentAttributes,
  never,
  Providers
> {}

/**
 * Grants a principal a Cosmos DB data-plane role
 * (`.../databaseAccounts/sqlRoleAssignments`), so apps reach data with Entra
 * ID instead of account keys. Azure RBAC roles such as Contributor don't
 * grant data access on Cosmos DB; this does.
 *
 * ### Granting Data Access
 * **Example:** An app identity reads and writes one database
 * ```typescript
 * yield* Azure.CosmosDB.SqlRoleAssignment("app-data", {
 *   resourceGroup,
 *   account: cosmos.accountName,
 *   principalId: identity.principalId,
 *   scope: Output.interpolate`/dbs/${db.name}`,
 * });
 * ```
 *
 * @resource
 */
export const SqlRoleAssignment = Resource<SqlRoleAssignment>("Azure.CosmosDB.SqlRoleAssignment");

const accountScope = (subscriptionId: string, resourceGroup: string, account: string) =>
  `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}/providers/Microsoft.DocumentDB/databaseAccounts/${account}`;

const fullRoleId = (accountId: string, role: string) =>
  role.startsWith("/") ? role : `${accountId}/sqlRoleDefinitions/${role}`;

/** A just-created identity takes a moment to replicate to Cosmos DB. */
const retryReplication = retryWhile(hasCode("BadRequest", "PrincipalNotFound"), { times: 10, spacing: "6 seconds" });

export const SqlRoleAssignmentProvider = () =>
  Provider.succeed(SqlRoleAssignment, {
    stables: ["name", "roleAssignmentId", "resourceGroup", "account"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      if (output === undefined || olds === undefined) return undefined;
      for (const key of ["resourceGroup", "account", "principalId", "roleDefinitionId", "scope"] as const) {
        const next = (news as Record<string, unknown>)[key];
        if (typeof next === "string" || next === undefined) {
          if ((next ?? "") !== (olds[key] ?? "")) return { action: "replace", deleteFirst: false } as const;
        } else return { action: "replace", deleteFirst: false } as const;
      }
      return undefined;
    }),

    // Not an ARM-tracked resource: deleted with its account.
    list: listNone,

    read: Effect.fn(function* ({ instanceId, olds, output }) {
      const client = yield* cosmosClient;
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const account = output?.account ?? olds.account;
      const name = output?.name ?? assignmentName(instanceId, undefined);
      const observed = yield* orUndefinedIfNotFound(
        azure("sqlResources.getSqlRoleAssignment", () => client.sqlResources.getSqlRoleAssignment(resourceGroup, account, name)),
      );
      return observed === undefined ? undefined : { name, roleAssignmentId: observed.id!, resourceGroup, account };
    }),

    reconcile: Effect.fn(function* ({ instanceId, news, output }) {
      const client = yield* cosmosClient;
      const { subscriptionId } = yield* azureEnvironment;
      const { resourceGroup, account } = news;
      const name = output?.name ?? assignmentName(instanceId, undefined);
      const accountId = accountScope(subscriptionId, resourceGroup, account);

      let observed = yield* orUndefinedIfNotFound(
        azure("sqlResources.getSqlRoleAssignment", () => client.sqlResources.getSqlRoleAssignment(resourceGroup, account, name)),
      );
      if (observed === undefined) {
        observed = yield* azure("sqlResources.createUpdateSqlRoleAssignment", () =>
          client.sqlResources.createUpdateSqlRoleAssignment(resourceGroup, account, name, {
            principalId: news.principalId,
            roleDefinitionId: fullRoleId(accountId, news.roleDefinitionId ?? CosmosDataRole.DataContributor),
            scope: `${accountId}${news.scope && news.scope !== "/" ? news.scope : ""}`,
          }),
        ).pipe(retryReplication);
      }
      return { name, roleAssignmentId: observed.id!, resourceGroup, account };
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* cosmosClient;
      yield* ignoreNotFound(
        azure("sqlResources.deleteSqlRoleAssignment", () =>
          client.sqlResources.deleteSqlRoleAssignment(output.resourceGroup, output.account, output.name),
        ),
      );
    }),
  });
