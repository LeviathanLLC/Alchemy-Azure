import * as Effect from "effect/Effect";
import { desiredTags, isOwned } from "../Arm.ts";

/**
 * Policy assignments and definitions carry no tags: Alchemy's ownership
 * markers (`alchemy::stack`, ...) go into their free-form `metadata`, next to
 * the user's own metadata and the `createdBy`/`updatedOn` fields Azure adds.
 */
export const ownedMetadata = (id: string, metadata: Record<string, unknown> | undefined) =>
  Effect.map(desiredTags(id, undefined), (tags) => ({ ...metadata, ...tags }));

/** String entries of observed metadata, for the ownership check. */
const stringEntries = (metadata: unknown) =>
  Object.fromEntries(
    Object.entries((metadata ?? {}) as Record<string, unknown>).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );

export const isOwnedMetadata = (id: string, metadata: unknown) => isOwned(id, stringEntries(metadata));

/** Keys Azure maintains in metadata itself. */
const AZURE_KEYS = new Set(["createdby", "createdon", "updatedby", "updatedon", "assignedby", "parameterscopes"]);

/** Whether the desired metadata keys all hold the desired values (Azure's own keys ignored). */
export const metadataMatches = (observed: unknown, desired: Record<string, unknown>) => {
  const current = (observed ?? {}) as Record<string, unknown>;
  const extra = Object.keys(current).filter((k) => !AZURE_KEYS.has(k.toLowerCase()) && !(k in desired));
  return extra.length === 0 && Object.entries(desired).every(([k, v]) => canonical(current[k]) === canonical(v));
};

/** JSON with object keys sorted, for comparing values Azure may reorder. */
export const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  ) ?? "undefined";
