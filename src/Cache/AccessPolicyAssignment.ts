import type { AccessPolicyAssignment as SdkAssignment } from "@azure/arm-redisenterprisecache";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, hasCode, ignoreNotFound, orUndefinedIfNotFound, physicalName, retryWhile, sameName } from "../Arm.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { redisEnterpriseClient } from "./Client.ts";

export interface AccessPolicyAssignmentProps {
  /** Resource group of the cache. Changing it replaces the assignment. */
  resourceGroup: string;
  /** Name of the `Azure.Cache.ManagedRedis` cache. Changing it replaces the assignment. */
  managedRedis: string;
  /** Object ID of the user, group, service principal or managed identity. Changing it replaces the assignment. */
  principalId: string;
  /**
   * Assignment name: 1-60 letters and digits. Generated when omitted.
   * Changing it replaces the assignment.
   */
  name?: string;
  /** Access policy. Azure Managed Redis has one built-in policy, `default` (full data access). @default "default" */
  accessPolicyName?: string;
}

export interface AccessPolicyAssignmentAttributes {
  /** Name of the assignment. */
  name: string;
  /** ARM ID of the assignment. */
  assignmentId: string;
  /** Resource group of the cache. */
  resourceGroup: string;
  /** Name of the cache. */
  managedRedis: string;
  /** Object ID the access is granted to: also the Redis user name it connects as. */
  principalId: string;
}

export interface AccessPolicyAssignment extends Resource<
  "Azure.Cache.AccessPolicyAssignment",
  AccessPolicyAssignmentProps,
  AccessPolicyAssignmentAttributes,
  never,
  Providers
> {}

/**
 * Data access to an `Azure.Cache.ManagedRedis` cache for an Entra ID
 * principal (`redisEnterprise/databases/accessPolicyAssignments`). The
 * principal connects with its object ID as the user name and an Entra token
 * as the password.
 *
 * ### Granting access
 * **Example:** An app's managed identity may use the cache
 * ```typescript
 * yield* Azure.Cache.AccessPolicyAssignment("app-cache", {
 *   resourceGroup: group.resourceGroupName,
 *   managedRedis: cache.managedRedisName,
 *   principalId: identity.principalId,
 * });
 * ```
 *
 * @resource
 */
export const AccessPolicyAssignment = Resource<AccessPolicyAssignment>("Azure.Cache.AccessPolicyAssignment");

const DATABASE = "default";

const assignmentName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 60, alphanumeric: true, lowercase: true });

const getAssignment = (resourceGroup: string, cache: string, name: string) =>
  Effect.flatMap(redisEnterpriseClient, (client) =>
    orUndefinedIfNotFound(
      azure("accessPolicyAssignment.get", () =>
        client.accessPolicyAssignmentOperations.get(resourceGroup, cache, DATABASE, name),
      ),
    ),
  );

const toAttrs = (
  resourceGroup: string,
  cache: string,
  name: string,
  a: SdkAssignment,
): AccessPolicyAssignmentAttributes => ({
  name,
  assignmentId: a.id!,
  resourceGroup,
  managedRedis: cache,
  principalId: a.user?.objectId ?? "",
});

/** The cache (or another assignment) still updating rejects writes for a while. */
const retryBusy = retryWhile(
  (e) => e.statusCode === 409 || hasCode("Conflict", "AnotherOperationInProgress", "ResourceBusy")(e),
  { times: 30, spacing: "20 seconds" },
);

export const AccessPolicyAssignmentProvider = () =>
  Provider.succeed(AccessPolicyAssignment, {
    stables: ["name", "assignmentId", "resourceGroup", "managedRedis", "principalId"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      const pinned = typeof n.name === "string";
      for (const [key, current] of [
        ["name", output.name],
        ["resourceGroup", output.resourceGroup],
        ["managedRedis", output.managedRedis],
        ["principalId", output.principalId],
      ] as const) {
        if (n[key] === undefined) continue;
        if (!isResolved(n[key]) || !sameName(n[key] as string, current))
          return { action: "replace", deleteFirst: pinned } as const;
      }
      if (isResolved(n.accessPolicyName) && (n.accessPolicyName ?? "default") !== (olds?.accessPolicyName ?? "default"))
        return { action: "replace", deleteFirst: true } as const;
      return undefined;
    }),

    // Untagged child of the cache: deleted with it, nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const cache = output?.managedRedis ?? olds.managedRedis;
      const name = output?.name ?? (yield* assignmentName(id, olds.name));
      const observed = yield* getAssignment(resourceGroup, cache, name);
      return observed === undefined ? undefined : toAttrs(resourceGroup, cache, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* redisEnterpriseClient;
      const { resourceGroup, managedRedis: cache } = news;
      const name = news.name ?? output?.name ?? (yield* assignmentName(id, undefined));
      const accessPolicyName = news.accessPolicyName ?? "default";
      const observed = yield* getAssignment(resourceGroup, cache, name);
      if (
        observed !== undefined &&
        observed.user?.objectId === news.principalId &&
        observed.accessPolicyName === accessPolicyName
      ) {
        return toAttrs(resourceGroup, cache, name, observed);
      }
      const written = yield* azure("accessPolicyAssignment.createUpdate", () =>
        client.accessPolicyAssignmentOperations.createUpdate(resourceGroup, cache, DATABASE, name, {
          accessPolicyName,
          user: { objectId: news.principalId },
        }),
      ).pipe(retryBusy);
      return toAttrs(resourceGroup, cache, name, written);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* redisEnterpriseClient;
      yield* ignoreNotFound(
        azure("accessPolicyAssignment.delete", () =>
          client.accessPolicyAssignmentOperations.delete(output.resourceGroup, output.managedRedis, DATABASE, output.name),
        ),
      ).pipe(retryBusy);
    }),
  });
