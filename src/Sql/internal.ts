import { isResolved } from "alchemy/Diff";
import { sameName } from "../Arm.ts";
import { reveal } from "../internal/Redaction.ts";
import { secretDigest } from "../internal/SecretDigest.ts";
import type * as Redacted from "effect/Redacted";

/** Tag holding a digest of a write-only admin password, so rotation is detectable. */
export const PASSWORD_TAG = "alchemy::password";

/** Keyed digest of a login and password (never the password itself); see `secretDigest`. */
export const passwordDigest = (
  instanceId: string,
  login: string | undefined,
  password: Redacted.Redacted<string> | string | undefined,
) => (password === undefined ? undefined : secretDigest(instanceId, `${login ?? ""}\u0000${reveal(password)}`));

/**
 * `diff` for an untagged child resource (a database or firewall rule on a
 * server): a change to its identity (`identity` keys, compared
 * case-insensitively) or to an `immutable` prop replaces it.
 * Unresolved identity values count as a change; unresolved immutable values don't.
 */
export const childDiff = (
  news: object,
  olds: object | undefined,
  output: object | undefined,
  identity: ReadonlyArray<string>,
  immutable: ReadonlyArray<string> = [],
) => {
  if (output === undefined) return undefined;
  const n = news as Record<string, unknown>;
  const pinned = typeof n.name === "string";
  const replace = { action: "replace", deleteFirst: pinned } as const;
  for (const key of identity) {
    const next = n[key];
    const current = (output as Record<string, unknown>)[key];
    if (next === undefined || typeof current !== "string") continue;
    if (!isResolved(next) || typeof next !== "string") return replace;
    if (!sameName(next as string, current)) return replace;
  }
  if (olds !== undefined) {
    for (const key of immutable) {
      const next = n[key];
      if (!isResolved(next)) continue;
      if (JSON.stringify(next) !== JSON.stringify((olds as Record<string, unknown>)[key])) return replace;
    }
  }
  return undefined;
};
