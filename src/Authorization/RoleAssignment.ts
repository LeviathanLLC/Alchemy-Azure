import type { RoleAssignment as SdkRoleAssignment } from "@azure/arm-authorization";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { createHash } from "node:crypto";
import { azure, hasCode, ignoreNotFound, orUndefinedIfNotFound, retryWhile } from "../Arm.ts";
import { authorizationClient } from "../Clients.ts";
import { azureEnvironment } from "../Environment.ts";
import type { Providers } from "../Providers.ts";
import { listNone } from "../internal/List.ts";

export interface RoleAssignmentProps {
  /**
   * ARM ID the role applies to: a subscription (`/subscriptions/{id}`), a
   * resource group, or a single resource (e.g. `account.storageAccountId`).
   * Changing it replaces the assignment.
   */
  scope: string;
  /**
   * Role to grant: a role definition GUID (see `Azure.Authorization.BuiltInRole`)
   * or a full role definition ID. Changing it replaces the assignment.
   */
  roleDefinitionId: string;
  /**
   * Object ID of the user, group or service principal (e.g. a managed
   * identity's `principalId`). Changing it replaces the assignment.
   */
  principalId: string;
  /**
   * Type of the principal. Set it for a principal created in the same
   * deploy: ARM then skips the directory lookup that fails until Entra
   * replicates the new principal.
   */
  principalType?: "ServicePrincipal" | "User" | "Group" | "ForeignGroup" | "Device";
  /**
   * GUID name of the assignment. Derived from the resource's instance ID
   * when omitted. Changing it replaces the assignment.
   */
  name?: string;
  /** Description of the assignment. */
  description?: string;
}

export interface RoleAssignmentAttributes {
  /** GUID name of the assignment. */
  name: string;
  /** ARM ID of the assignment. */
  roleAssignmentId: string;
  /** Scope of the assignment. */
  scope: string;
  /** Full role definition ID. */
  roleDefinitionId: string;
  /** Object ID of the principal. */
  principalId: string;
}

export interface RoleAssignment extends Resource<
  "Azure.Authorization.RoleAssignment",
  RoleAssignmentProps,
  RoleAssignmentAttributes,
  never,
  Providers
> {}

/**
 * An Azure RBAC role assignment (`Microsoft.Authorization/roleAssignments`):
 * grants a principal a role at a scope.
 *
 * The deploying identity needs `Microsoft.Authorization/roleAssignments/write`
 * on the scope (Owner, User Access Administrator, or Role Based Access
 * Control Administrator).
 *
 * ### Granting Access
 * **Example:** Let a managed identity write blobs
 * ```typescript
 * yield* Azure.Authorization.RoleAssignment("app-writes-blobs", {
 *   scope: account.storageAccountId,
 *   roleDefinitionId: Azure.Authorization.BuiltInRole.StorageBlobDataContributor,
 *   principalId: identity.principalId,
 *   principalType: "ServicePrincipal",
 * });
 * ```
 *
 * @resource
 */
export const RoleAssignment = Resource<RoleAssignment>("Azure.Authorization.RoleAssignment");

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A stable GUID for the instance: new on replacement, same across updates. */
export const assignmentName = (instanceId: string, name: string | undefined) => {
  if (name !== undefined) return name;
  const hex = createHash("sha256").update(`alchemy-azure/role-assignment/${instanceId}`).digest("hex");
  // Format as an RFC 4122 version-4-shaped GUID.
  const variant = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

/** Expand a role GUID to a full role definition ID in the scope's subscription. */
export const fullRoleDefinitionId = (roleDefinitionId: string, scope: string, defaultSubscription: string) => {
  if (!GUID.test(roleDefinitionId)) return roleDefinitionId;
  const subscription = scope.match(/^\/subscriptions\/([^/]+)/i)?.[1] ?? defaultSubscription;
  return `/subscriptions/${subscription}/providers/Microsoft.Authorization/roleDefinitions/${roleDefinitionId}`;
};

const roleGuid = (roleDefinitionId: string) => roleDefinitionId.split("/").at(-1)!.toLowerCase();

const getAssignment = (scope: string, name: string) =>
  Effect.flatMap(authorizationClient, (client) =>
    orUndefinedIfNotFound(azure("roleAssignments.get", () => client.roleAssignments.get(scope, name))),
  );

const toAttrs = (scope: string, name: string, assignment: SdkRoleAssignment): RoleAssignmentAttributes => ({
  name,
  roleAssignmentId: assignment.id!,
  scope,
  roleDefinitionId: assignment.roleDefinitionId!,
  principalId: assignment.principalId!,
});

export const RoleAssignmentProvider = () =>
  Provider.succeed(RoleAssignment, {
    stables: ["name", "roleAssignmentId", "scope", "roleDefinitionId", "principalId"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      // A role assignment's scope, role and principal can't change in place.
      for (const key of ["scope", "principalId", "name"] as const) {
        if (n[key] === undefined) continue;
        if (typeof n[key] !== "string") return { action: "replace" } as const;
        if ((n[key] as string).toLowerCase() !== output[key].toLowerCase())
          return { action: "replace" } as const;
      }
      if (typeof n.roleDefinitionId !== "string") return { action: "replace" } as const;
      if (roleGuid(n.roleDefinitionId) !== roleGuid(output.roleDefinitionId))
        return { action: "replace" } as const;
      return undefined;
    }),

    // Role assignments carry no tags. Those scoped to a resource or group are
    // removed with it; nuke has nothing to list.
    list: listNone,

    read: Effect.fn(function* ({ instanceId, olds, output }) {
      const scope = output?.scope ?? olds.scope;
      const name = output?.name ?? assignmentName(instanceId, olds.name);
      const observed = yield* getAssignment(scope, name);
      // The name is derived from this resource's own instance ID, so an
      // assignment found under it is ours.
      return observed === undefined ? undefined : toAttrs(scope, name, observed);
    }),

    reconcile: Effect.fn(function* ({ instanceId, news, output }) {
      const env = yield* azureEnvironment;
      const client = yield* authorizationClient;
      const { scope } = news;
      const name = news.name ?? output?.name ?? assignmentName(instanceId, undefined);
      const roleDefinitionId = fullRoleDefinitionId(news.roleDefinitionId, scope, env.subscriptionId);

      const observed = yield* getAssignment(scope, name);
      if (observed !== undefined && (observed.description ?? undefined) === news.description) {
        return toAttrs(scope, name, observed);
      }
      // PUT creates the assignment or updates its description. A principal
      // created moments ago may not have replicated in Entra yet.
      const assignment = yield* azure("roleAssignments.create", () =>
        client.roleAssignments.create(scope, name, {
          roleDefinitionId,
          principalId: news.principalId,
          principalType: news.principalType,
          description: news.description,
        }),
      ).pipe(retryWhile(hasCode("PrincipalNotFound", "RoleDefinitionDoesNotExist")));
      return toAttrs(scope, name, assignment);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* authorizationClient;
      yield* ignoreNotFound(
        azure("roleAssignments.delete", () => client.roleAssignments.delete(output.scope, output.name)),
      );
    }),
  });
