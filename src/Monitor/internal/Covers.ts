const isEmpty = (value: unknown) =>
  value === undefined ||
  value === null ||
  (Array.isArray(value) && value.length === 0) ||
  (typeof value === "object" && !Array.isArray(value) && Object.values(value as object).every(isEmpty));

/**
 * Whether `observed` carries everything in `desired`. Azure echoes extra
 * read-only fields (a destination's `workspaceId`) and changes the casing of
 * ARM IDs, so strings compare case-insensitively and extra fields are fine.
 */
export const covers = (observed: unknown, desired: unknown): boolean => {
  if (isEmpty(desired)) return true;
  if (Array.isArray(desired)) {
    return (
      Array.isArray(observed) &&
      observed.length === desired.length &&
      desired.every((item, i) => covers(observed[i], item))
    );
  }
  if (typeof desired === "object") {
    if (observed === null || typeof observed !== "object" || Array.isArray(observed)) return false;
    return Object.entries(desired as Record<string, unknown>).every(([key, value]) =>
      covers((observed as Record<string, unknown>)[key], value),
    );
  }
  if (typeof desired === "string" && typeof observed === "string") return desired.toLowerCase() === observed.toLowerCase();
  return observed === desired;
};
