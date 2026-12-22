import type { ManagementLockObject } from "@azure/arm-locks";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, hasCode, ignoreNotFound, orUndefinedIfNotFound, physicalName, retryWhile } from "../Arm.ts";
import type { Providers } from "../Providers.ts";
import { listNone } from "../internal/List.ts";
import { locksClient, scopePath } from "./Client.ts";

export interface ManagementLockProps {
  /**
   * ARM ID to lock: a resource group (`group.resourceGroupId`) or a single
   * resource. The lock covers everything below it. Changing it replaces the lock.
   */
  scope: string;
  /** Lock name (at most 90 characters). Generated when omitted. Changing it replaces the lock. */
  name?: string;
  /**
   * `CanNotDelete`: resources can change but not be deleted. `ReadOnly`:
   * nothing below the scope can change; this also blocks POST actions such
   * as listing storage keys, which many resources (and their providers) need.
   * @default "CanNotDelete"
   */
  level?: "CanNotDelete" | "ReadOnly";
  /** Why the lock is there (at most 512 characters). */
  notes?: string;
  /**
   * Anything from the resources the lock covers, e.g. their IDs. The lock
   * then depends on them, so on destroy it is removed before them: without
   * it, deleting a covered resource fails with `ScopeLocked` when the engine
   * gets to it first. Never sent to Azure; changing it changes nothing.
   */
  dependsOn?: unknown[];
}

export interface ManagementLockAttributes {
  /** Name of the lock. */
  name: string;
  /** ARM ID of the lock. */
  lockId: string;
  /** Locked scope. */
  scope: string;
  /** Lock level. */
  level: string;
}

export interface ManagementLock extends Resource<
  "Azure.Governance.ManagementLock",
  ManagementLockProps,
  ManagementLockAttributes,
  never,
  Providers
> {}

/**
 * A management lock (`Microsoft.Authorization/locks`) that stops a resource
 * group or resource, and everything below it, from being deleted
 * (`CanNotDelete`) or changed (`ReadOnly`). The deploying identity needs
 * `Microsoft.Authorization/locks/*` (Owner or User Access Administrator).
 *
 * A lock blocks destroying what it covers, so list the covered resources in
 * `dependsOn`: the lock is then removed first. Locks carry no tags; one found
 * under this resource's generated name is treated as its own.
 *
 * ### Locking Resources
 * **Example:** Protect a storage account and its containers from deletion
 * ```typescript
 * yield* Azure.Governance.ManagementLock("keep-data", {
 *   scope: account.storageAccountId,
 *   notes: "Production data",
 *   dependsOn: [container.containerId],
 * });
 * ```
 *
 * @resource
 */
export const ManagementLock = Resource<ManagementLock>("Azure.Governance.ManagementLock");

const lockName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 90 });

const getLock = (scope: string, name: string) =>
  Effect.flatMap(locksClient, (client) =>
    orUndefinedIfNotFound(azure("managementLocks.getByScope", () => client.managementLocks.getByScope(scopePath(scope), name))),
  );

const toAttrs = (scope: string, name: string, lock: ManagementLockObject): ManagementLockAttributes => ({
  name,
  lockId: lock.id!,
  scope,
  level: lock.level,
});

export const ManagementLockProvider = () =>
  Provider.succeed(ManagementLock, {
    stables: ["name", "lockId", "scope"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      for (const [key, current] of [
        ["scope", output.scope],
        ["name", output.name],
      ] as const) {
        if (n[key] === undefined || !isResolved(n[key])) continue;
        if (typeof n[key] !== "string" || (n[key] as string).toLowerCase() !== current.toLowerCase())
          return { action: "replace" } as const;
      }
      return undefined;
    }),

    // Locks carry no tags: nothing for nuke to list. Those on a resource group go with it.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const scope = output?.scope ?? olds.scope;
      const name = output?.name ?? (yield* lockName(id, olds.name));
      const observed = yield* getLock(scope, name);
      return observed === undefined ? undefined : toAttrs(scope, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* locksClient;
      const { scope } = news;
      const name = news.name ?? output?.name ?? (yield* lockName(id, undefined));
      const level = news.level ?? "CanNotDelete";
      const observed = yield* getLock(scope, name);
      if (observed !== undefined && observed.level === level && (observed.notes ?? undefined) === news.notes) {
        return toAttrs(scope, name, observed);
      }
      const lock = yield* azure("managementLocks.createOrUpdateByScope", () =>
        client.managementLocks.createOrUpdateByScope(scopePath(scope), name, { level, notes: news.notes }),
      );
      return toAttrs(scope, name, lock);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* locksClient;
      // Lock writes take a few seconds to apply; a delete right after a write can conflict.
      yield* ignoreNotFound(
        azure("managementLocks.deleteByScope", () => client.managementLocks.deleteByScope(scopePath(output.scope), output.name)),
      ).pipe(retryWhile(hasCode("Conflict", "ScopeLocked"), { times: 10, spacing: "6 seconds" }));
    }),
  });
