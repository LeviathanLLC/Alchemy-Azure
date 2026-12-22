import * as Effect from "effect/Effect";
import { hasCode, physicalName, retryWhile } from "../Arm.ts";

/**
 * Names of fleets and their children: lowercase letters, digits and
 * hyphens, starting and ending with a letter or digit.
 */
export const fleetChildName = (id: string, name: string | undefined, maxLength = 50) =>
  physicalName(id, name, { maxLength, lowercase: true }).pipe(Effect.map((n) => n.replace(/-+$/, "")));

/**
 * A fleet runs one operation at a time (a member joining, a strategy being
 * written): retry while another is in progress.
 */
export const retryBusy = retryWhile(
  hasCode("OperationNotAllowed", "AnotherOperationInProgress", "ResourceBusy", "EtagMismatch", "PreconditionFailed"),
  { times: 30, spacing: "10 seconds" },
);

/** Stable JSON: object keys sorted, `undefined` dropped. */
export const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, v) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  );
