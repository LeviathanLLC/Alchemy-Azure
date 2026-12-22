import { isResolved } from "alchemy/Diff";
import type { Input } from "alchemy/Input";
import { sameLocation, sameName } from "../Arm.ts";

type Placed = { name?: string; resourceGroup?: string; location?: string };

/**
 * Shared `diff` for ARM resources. Azure can't rename a resource or move it
 * to another resource group or region, so a change to `name`,
 * `resourceGroup`, `location` or any key in `immutable` replaces it.
 *
 * Unresolved values (Outputs of resources still being created/replaced)
 * count as a change only for placement props whose current value is known,
 * since a resource group being replaced moves everything in it.
 *
 * A replacement whose `name` is pinned (user-supplied) deletes the old
 * resource first, since two resources can't share the name.
 */
export const armDiff = <P extends object>(
  news: Input<P>,
  output: { name: string; resourceGroup?: string; location?: string } | undefined,
  olds: P | undefined,
  immutable: ReadonlyArray<keyof P & string> = [],
) => {
  if (output === undefined) return undefined;
  const desired = news as Input<Placed> & Record<string, unknown>;
  const pinned = typeof desired.name === "string";
  const replace = { action: "replace", deleteFirst: pinned } as const;

  if (desired.name !== undefined) {
    if (!isResolved(desired.name)) return replace;
    if (!sameName(desired.name as string, output.name)) return replace;
  }
  if (desired.resourceGroup !== undefined && output.resourceGroup !== undefined) {
    if (!isResolved(desired.resourceGroup)) return replace;
    if (!sameName(desired.resourceGroup as string, output.resourceGroup)) {
      // Same name in another group is fine side by side.
      return { action: "replace", deleteFirst: false } as const;
    }
  }
  if (desired.location !== undefined && output.location !== undefined) {
    if (!isResolved(desired.location)) return replace;
    if (!sameLocation(desired.location as string, output.location)) return replace;
  }
  if (olds !== undefined) {
    for (const key of immutable) {
      const next = (news as Record<string, unknown>)[key];
      if (!isResolved(next)) continue;
      const prev = (olds as Record<string, unknown>)[key];
      if (JSON.stringify(next) !== JSON.stringify(prev)) return replace;
    }
  }
  return undefined;
};
