import type { RoleDefinition as SdkRoleDefinition } from "@azure/arm-authorization";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { createHash } from "node:crypto";
import { azure, hasCode, ignoreNotFound, orUndefinedIfNotFound, physicalName, retryWhile } from "../Arm.ts";
import { authorizationClient } from "../Clients.ts";
import type { Providers } from "../Providers.ts";
import { listNone } from "../internal/List.ts";

export interface RoleDefinitionProps {
  /**
   * Scopes the role can be assigned at: subscriptions, resource groups or
   * resources. The first one is where the definition is created; changing
   * it replaces the role.
   */
  assignableScopes: string[];
  /**
   * Display name, unique in the tenant. Generated (unique per stack, stage
   * and ID) when omitted.
   */
  roleName?: string;
  /** Description of the role. */
  description?: string;
  /** Control-plane actions allowed, e.g. `"Microsoft.Storage/storageAccounts/read"`. */
  actions?: string[];
  /** Actions excluded from `actions`. */
  notActions?: string[];
  /** Data-plane actions allowed, e.g. `"Microsoft.Storage/storageAccounts/blobServices/containers/blobs/read"`. */
  dataActions?: string[];
  /** Data actions excluded from `dataActions`. */
  notDataActions?: string[];
  /**
   * GUID name of the definition. Derived from the resource's instance ID when
   * omitted. Changing it replaces the role.
   */
  name?: string;
}

export interface RoleDefinitionAttributes {
  /** GUID name of the definition. */
  name: string;
  /** Full role definition ID: pass it to `RoleAssignment.roleDefinitionId`. */
  roleDefinitionId: string;
  /** Display name. */
  roleName: string;
  /** Scope the definition was created at. */
  scope: string;
}

export interface RoleDefinition extends Resource<
  "Azure.Authorization.RoleDefinition",
  RoleDefinitionProps,
  RoleDefinitionAttributes,
  never,
  Providers
> {}

/**
 * A custom Azure RBAC role (`Microsoft.Authorization/roleDefinitions`).
 * The deploying identity needs `Microsoft.Authorization/roleDefinitions/write`
 * (Owner or User Access Administrator). Role names are unique in the tenant;
 * a generated one includes the stack, stage and a unique suffix.
 *
 * New roles take a while to replicate: assigning one in the same deploy can
 * fail at first, and a role can't be deleted while assignments of it remain.
 * Both are retried.
 *
 * ### Creating a Role
 * **Example:** Read-only access to blobs in one resource group
 * ```typescript
 * const reader = yield* Azure.Authorization.RoleDefinition("blob-reader", {
 *   assignableScopes: [group.resourceGroupId],
 *   actions: ["Microsoft.Storage/storageAccounts/blobServices/containers/read"],
 *   dataActions: ["Microsoft.Storage/storageAccounts/blobServices/containers/blobs/read"],
 * });
 * yield* Azure.Authorization.RoleAssignment("app-reads-blobs", {
 *   scope: group.resourceGroupId,
 *   roleDefinitionId: reader.roleDefinitionId,
 *   principalId: identity.principalId,
 *   principalType: "ServicePrincipal",
 * });
 * ```
 *
 * @resource
 */
export const RoleDefinition = Resource<RoleDefinition>("Azure.Authorization.RoleDefinition");

/** A stable GUID for the instance: new on replacement, same across updates. */
const definitionName = (instanceId: string, name: string | undefined) => {
  if (name !== undefined) return name;
  const hex = createHash("sha256").update(`alchemy-azure/role-definition/${instanceId}`).digest("hex");
  const variant = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

/** The SDK puts its own `/` before the scope. */
const scopePath = (armId: string) => armId.replace(/^\/+/, "");

const roleNameOf = (id: string, roleName: string | undefined) => physicalName(id, roleName, { maxLength: 128 });

const getDefinition = (scope: string, name: string) =>
  Effect.flatMap(authorizationClient, (client) =>
    orUndefinedIfNotFound(azure("roleDefinitions.get", () => client.roleDefinitions.get(scopePath(scope), name))),
  ).pipe(Effect.catchIf(hasCode("RoleDefinitionDoesNotExist"), () => Effect.succeed(undefined)));

const toAttrs = (scope: string, name: string, def: SdkRoleDefinition): RoleDefinitionAttributes => ({
  name,
  roleDefinitionId: def.id!,
  roleName: def.roleName ?? "",
  scope,
});

const sorted = (values: readonly string[] | undefined, lower = true) =>
  [...(values ?? [])].map((v) => (lower ? v.toLowerCase() : v)).sort();

const view = (d: {
  roleName?: string;
  description?: string;
  actions?: string[];
  notActions?: string[];
  dataActions?: string[];
  notDataActions?: string[];
  assignableScopes?: string[];
}) =>
  JSON.stringify({
    roleName: d.roleName ?? "",
    description: d.description ?? "",
    actions: sorted(d.actions),
    notActions: sorted(d.notActions),
    dataActions: sorted(d.dataActions),
    notDataActions: sorted(d.notDataActions),
    assignableScopes: sorted(d.assignableScopes),
  });

const observedView = (def: SdkRoleDefinition) => {
  const p = def.permissions?.[0] ?? {};
  return view({
    roleName: def.roleName,
    description: def.description,
    actions: p.actions,
    notActions: p.notActions,
    dataActions: p.dataActions,
    notDataActions: p.notDataActions,
    assignableScopes: def.assignableScopes,
  });
};

export const RoleDefinitionProvider = () =>
  Provider.succeed(RoleDefinition, {
    stables: ["name", "roleDefinitionId", "scope"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      if (typeof n.name === "string" && n.name.toLowerCase() !== output.name.toLowerCase())
        return { action: "replace" } as const;
      const scopes = n.assignableScopes;
      const first = Array.isArray(scopes) ? scopes[0] : undefined;
      if (typeof first === "string" && isResolved(first) && first.toLowerCase() !== output.scope.toLowerCase())
        return { action: "replace" } as const;
      return undefined;
    }),

    // Role definitions carry no tags: nothing for nuke to list. A role created
    // at a resource group's scope is not deleted with the group.
    list: listNone,

    read: Effect.fn(function* ({ instanceId, olds, output }) {
      const scope = output?.scope ?? olds.assignableScopes[0]!;
      const name = output?.name ?? definitionName(instanceId, olds.name);
      const observed = yield* getDefinition(scope, name);
      // The name is derived from this resource's own instance ID, so a role found under it is ours.
      return observed === undefined ? undefined : toAttrs(scope, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, instanceId, news, output }) {
      const client = yield* authorizationClient;
      const scope = news.assignableScopes[0]!;
      const name = news.name ?? output?.name ?? definitionName(instanceId, undefined);
      const roleName = news.roleName ?? (output?.roleName || (yield* roleNameOf(id, undefined)));
      const desired = { ...news, roleName };

      const observed = yield* getDefinition(scope, name);
      if (observed !== undefined && observedView(observed) === view(desired)) return toAttrs(scope, name, observed);

      const def = yield* azure("roleDefinitions.createOrUpdate", () =>
        client.roleDefinitions.createOrUpdate(scopePath(scope), name, {
          roleName,
          description: news.description,
          roleType: "CustomRole",
          permissions: [
            {
              actions: news.actions ?? [],
              notActions: news.notActions ?? [],
              dataActions: news.dataActions ?? [],
              notDataActions: news.notDataActions ?? [],
            },
          ],
          assignableScopes: news.assignableScopes,
        }),
      );
      return toAttrs(scope, name, def);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* authorizationClient;
      // Assignments of the role, deleted just before, take a while to disappear.
      yield* ignoreNotFound(
        azure("roleDefinitions.delete", () => client.roleDefinitions.delete(scopePath(output.scope), output.name)),
      ).pipe(
        Effect.catchIf(hasCode("RoleDefinitionDoesNotExist"), () => Effect.void),
        retryWhile(hasCode("RoleDefinitionHasAssignments"), { times: 20, spacing: "15 seconds" }),
      );
    }),
  });
