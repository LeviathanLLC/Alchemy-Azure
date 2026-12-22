import { isResolved } from "alchemy/Diff";
import { sameName } from "../Arm.ts";

/**
 * Replace when one of the identifying props (service, resource group,
 * entity name) changes; delete first when the name is pinned, since the
 * replacement would reuse it.
 */
export const childReplace = (news: object, current: Record<string, string | undefined>) => {
  const n = news as Record<string, unknown>;
  const pinned = typeof n.name === "string";
  for (const [key, value] of Object.entries(current)) {
    if (n[key] === undefined || !isResolved(n[key])) continue;
    if (typeof n[key] !== "string" || !sameName(n[key] as string, value)) {
      return { action: "replace", deleteFirst: pinned } as const;
    }
  }
  return undefined;
};

/** Collapse whitespace between and around XML tags, for comparing policies. */
export const normalizeXml = (xml: string | undefined) =>
  (xml ?? "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/>\s+</g, "><")
    .replace(/\s+/g, " ")
    .replace(/\s*\/>/g, "/>")
    .trim();

export const sortedLower = (values: readonly string[] | undefined) =>
  [...(values ?? [])].map((v) => v.toLowerCase()).sort().join(",");
