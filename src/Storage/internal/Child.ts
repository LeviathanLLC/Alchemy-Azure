import { sameName } from "../../Arm.ts";

/** Keys that place a storage-account child; changing any of them replaces it. */
const PLACEMENT = ["name", "resourceGroup", "storageAccount"] as const;

/**
 * Replace a storage-account child when its name, resource group or account
 * changes. A pinned name must be freed first, so the old one is deleted first.
 */
export const placementChanged = (
  news: object,
  output: { name: string; resourceGroup: string; storageAccount: string },
) => {
  const n = news as Partial<Record<(typeof PLACEMENT)[number], unknown>>;
  for (const key of PLACEMENT) {
    const value = n[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || !sameName(value, output[key]))
      return { action: "replace", deleteFirst: typeof n.name === "string" } as const;
  }
  return undefined;
};

/** Order-insensitive equality of string maps (metadata). */
export const sameStringMap = (a: Record<string, string> | undefined, b: Record<string, string> | undefined) =>
  JSON.stringify(Object.entries(a ?? {}).sort()) === JSON.stringify(Object.entries(b ?? {}).sort());

/** JSON with sorted keys and without `undefined` members, for comparing nested settings. */
export const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, v) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v)
            .filter(([, x]) => x !== undefined)
            .sort(([a], [b]) => a.localeCompare(b)),
        )
      : v,
  );
