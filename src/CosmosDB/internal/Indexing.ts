import type { IndexingPolicy } from "@azure/arm-cosmosdb";

/** The parts of an indexing policy a user sets, normalized; Azure adds `_etag` exclusion and defaults. */
export const indexingView = (p: IndexingPolicy | undefined) => ({
  indexingMode: (p?.indexingMode ?? "consistent").toLowerCase(),
  includedPaths: (p?.includedPaths ?? [{ path: "/*" }]).map((x) => x.path).sort(),
  excludedPaths: (p?.excludedPaths ?? []).map((x) => x.path).filter((x) => x !== '/"_etag"/?').sort(),
  compositeIndexes: JSON.stringify(p?.compositeIndexes ?? []),
});
