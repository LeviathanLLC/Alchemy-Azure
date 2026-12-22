import { isResolved } from "alchemy/Diff";
import type { Input } from "alchemy/Input";

/**
 * The non-replacing diff of a resource with an optional system-assigned
 * identity: its `principalId` stays stable unless the identity is switched on
 * or off, so role assignments to it aren't replaced by every update.
 */
export const identityDiff = <P extends { systemAssignedIdentity?: boolean }>(
  news: Input<P>,
  olds: P | undefined,
  stables: string[],
) => {
  const next = (news as { systemAssignedIdentity?: unknown }).systemAssignedIdentity;
  const identityKept = isResolved(next) && (next ?? false) === (olds?.systemAssignedIdentity ?? false);
  const all = identityKept ? [...stables, "principalId"] : stables;
  const unchanged = olds !== undefined && isResolved(news) && JSON.stringify(news) === JSON.stringify(olds);
  return unchanged ? ({ action: "noop", stables: all } as const) : ({ action: "update", stables: all } as const);
};
