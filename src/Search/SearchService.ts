import type { SearchService as SdkSearchService } from "@azure/arm-search";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import {
  azure,
  desiredTags,
  ensureRegistered,
  ignoreNotFound,
  isOwned,
  orUndefinedIfNotFound,
  physicalName,
  resolveLocation,
  tagsDiffer,
  userTags,
} from "../Arm.ts";
import { armDiff } from "../internal/Diff.ts";
import { identityDiff } from "../internal/IdentityDiff.ts";
import { listOwned } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { searchClient } from "./Client.ts";

export interface SearchServiceProps {
  /** Resource group to create the service in. Changing it replaces the service. */
  resourceGroup: string;
  /**
   * Globally unique service name: 2-60 lowercase letters, digits and `-`.
   * Generated when omitted. Changing it replaces the service.
   */
  name?: string;
  /**
   * Location of the service. Changing it replaces the service.
   * @default the resource group's location
   */
  location?: string;
  /**
   * Pricing tier. `free` is limited to one service per subscription and
   * shares hardware with other customers. Changing it replaces the service.
   * @default "free"
   */
  sku?:
    | "free"
    | "basic"
    | "standard"
    | "standard2"
    | "standard3"
    | "storage_optimized_l1"
    | "storage_optimized_l2";
  /** Replicas (query capacity): 1-3 on basic, 1-12 on standard tiers, 1 on free. @default 1 */
  replicaCount?: number;
  /** Partitions (storage and indexing capacity): 1, 2, 3, 4, 6 or 12 on standard tiers, 1 otherwise. @default 1 */
  partitionCount?: number;
  /**
   * `HighDensity` allows up to 1000 indexes per partition on standard3.
   * Changing it replaces the service.
   * @default "Default"
   */
  hostingMode?: "Default" | "HighDensity";
  /** Allow access from the public internet. @default "Enabled" */
  publicNetworkAccess?: "Enabled" | "Disabled";
  /**
   * Reject API keys: callers then need Entra ID and a role such as
   * `Search Index Data Reader`. @default false
   */
  disableLocalAuth?: boolean;
  /**
   * Accept Entra ID tokens as well as API keys, answering failed token
   * authentication with this status. Omitted (and `disableLocalAuth` off):
   * API keys only.
   */
  aadAuthFailureMode?: "http403" | "http401WithBearerChallenge";
  /**
   * Semantic ranker plan (basic and higher). Omitted: left as Azure has it.
   */
  semanticSearch?: "disabled" | "free" | "standard";
  /** Give the service a system-assigned identity (basic and higher), e.g. to read data sources with RBAC. @default false */
  systemAssignedIdentity?: boolean;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface SearchServiceAttributes {
  /** Name of the service. */
  name: string;
  /** Name of the service (alias of `name`). */
  searchServiceName: string;
  /** ARM ID of the service: use it as a role-assignment scope. */
  searchServiceId: string;
  /** Data-plane endpoint, e.g. `https://my-search.search.windows.net`. */
  endpoint: string;
  /** Primary admin API key (empty with `disableLocalAuth`). */
  primaryAdminKey: Redacted.Redacted<string>;
  /** The service's default query API key, for read-only clients (empty with `disableLocalAuth`). */
  queryKey: Redacted.Redacted<string>;
  /** Principal ID of the system-assigned identity, if enabled. */
  principalId: string | undefined;
  /** Resource group of the service. */
  resourceGroup: string;
  /** Location of the service. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface SearchService extends Resource<
  "Azure.Search.SearchService",
  SearchServiceProps,
  SearchServiceAttributes,
  never,
  Providers
> {}

/**
 * An Azure AI Search service (`Microsoft.Search/searchServices`): full-text,
 * vector and hybrid search over your indexes, e.g. the retrieval half of a
 * RAG application next to an `Azure.CognitiveServices.Account`.
 *
 * Indexes, indexers and data sources live in the service's data plane and
 * are not managed here.
 *
 * ### Creating a Search Service
 * **Example:** Free service that accepts Entra ID tokens as well as keys
 * ```typescript
 * const search = yield* Azure.Search.SearchService("search", {
 *   resourceGroup: group.resourceGroupName,
 *   aadAuthFailureMode: "http401WithBearerChallenge",
 * });
 * // search.endpoint, search.queryKey
 * ```
 *
 * @resource
 */
export const SearchService = Resource<SearchService>("Azure.Search.SearchService");

const serviceName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 60, lowercase: true });

const getService = (resourceGroup: string, name: string) =>
  Effect.flatMap(searchClient, (client) =>
    orUndefinedIfNotFound(azure("services.get", () => client.services.get(resourceGroup, name))),
  );

const empty = Redacted.make("");

/** Admin and query keys; none when API keys are off (or can't be read). */
const keysOf = (resourceGroup: string, name: string, service: SdkSearchService) =>
  Effect.gen(function* () {
    if (service.disableLocalAuth) return { admin: empty, query: empty };
    const client = yield* searchClient;
    const admin = yield* azure("adminKeys.get", () => client.adminKeys.get(resourceGroup, name)).pipe(
      Effect.map((k) => Redacted.make(k.primaryKey ?? "")),
      Effect.orElseSucceed(() => empty),
    );
    const query = yield* azure("queryKeys.listBySearchService", async () => {
      for await (const key of client.queryKeys.listBySearchService(resourceGroup, name)) return key.key ?? "";
      return "";
    }).pipe(
      Effect.map((k) => Redacted.make(k)),
      Effect.orElseSucceed(() => empty),
    );
    return { admin, query };
  });

const toAttrs = (
  resourceGroup: string,
  name: string,
  s: SdkSearchService,
  keys: { admin: Redacted.Redacted<string>; query: Redacted.Redacted<string> },
): SearchServiceAttributes => ({
  name,
  searchServiceName: name,
  searchServiceId: s.id!,
  endpoint: (s.endpoint ?? `https://${name}.search.windows.net`).replace(/\/$/, ""),
  primaryAdminKey: keys.admin,
  queryKey: keys.query,
  principalId: s.identity?.principalId,
  resourceGroup,
  location: s.location ?? "",
  tags: userTags(s.tags),
});

const hasSystemIdentity = (s: SdkSearchService) => String(s.identity?.type ?? "").includes("SystemAssigned");

type AuthMode = "none" | "apiKeyOnly" | `aadOrApiKey:${string}`;

const desiredAuth = (news: SearchServiceProps): AuthMode =>
  news.disableLocalAuth ? "none" : news.aadAuthFailureMode ? `aadOrApiKey:${news.aadAuthFailureMode}` : "apiKeyOnly";

const observedAuth = (s: SdkSearchService): AuthMode => {
  if (s.disableLocalAuth) return "none";
  const aad = s.authOptions?.aadOrApiKey;
  return aad ? `aadOrApiKey:${aad.aadAuthFailureMode ?? ""}` : "apiKeyOnly";
};

const STABLES: Array<keyof SearchServiceAttributes> = ["name", "searchServiceName", "searchServiceId", "endpoint", "resourceGroup", "location"];

export const SearchServiceProvider = () =>
  Provider.succeed(SearchService, {
    stables: STABLES,

    diff: Effect.fn(function* ({ news, olds, output }) {
      const replace = armDiff(news, output, olds, ["sku", "hostingMode"]);
      return replace ?? (output === undefined ? undefined : identityDiff(news, olds, STABLES));
    }),

    list: () =>
      listOwned("Microsoft.Search/searchServices", (r) =>
        Effect.gen(function* () {
          const s = yield* getService(r.resourceGroup, r.name);
          return s && toAttrs(r.resourceGroup, r.name, s, yield* keysOf(r.resourceGroup, r.name, s));
        }),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* serviceName(id, olds.name));
      const observed = yield* getService(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed, yield* keysOf(resourceGroup, name, observed));
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Search");
      const client = yield* searchClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* serviceName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const replicaCount = news.replicaCount ?? 1;
      const partitionCount = news.partitionCount ?? 1;
      const publicNetworkAccess = news.publicNetworkAccess ?? "Enabled";
      const identity = news.systemAssignedIdentity ?? false;
      const auth = desiredAuth(news);

      let observed = yield* getService(resourceGroup, name);
      const inSync =
        observed !== undefined &&
        (observed.replicaCount ?? 1) === replicaCount &&
        (observed.partitionCount ?? 1) === partitionCount &&
        String(observed.publicNetworkAccess ?? "Enabled").toLowerCase() === publicNetworkAccess.toLowerCase() &&
        observedAuth(observed) === auth &&
        (news.semanticSearch === undefined ||
          String(observed.semanticSearch ?? "disabled").toLowerCase() === news.semanticSearch) &&
        hasSystemIdentity(observed) === identity &&
        !tagsDiffer(observed.tags, tags);

      if (!inSync) {
        const location =
          observed?.location ?? (yield* resolveLocation(resourceGroup, news.location, output?.location));
        // A full PUT: the auth options and disableLocalAuth must change together.
        observed = yield* azure("services.createOrUpdate", () =>
          client.services.createOrUpdate(resourceGroup, name, {
            location,
            tags,
            sku: { name: news.sku ?? "free" },
            replicaCount,
            partitionCount,
            hostingMode: news.hostingMode ?? "Default",
            publicNetworkAccess,
            disableLocalAuth: news.disableLocalAuth ?? false,
            ...(auth === "apiKeyOnly" ? { authOptions: { apiKeyOnly: {} } } : {}),
            ...(auth.startsWith("aadOrApiKey:")
              ? { authOptions: { aadOrApiKey: { aadAuthFailureMode: news.aadAuthFailureMode } } }
              : {}),
            ...(news.semanticSearch !== undefined
              ? { semanticSearch: news.semanticSearch }
              : observed?.semanticSearch
                ? { semanticSearch: observed.semanticSearch }
                : {}),
            identity: { type: identity ? "SystemAssigned" : "None" },
          }),
        );
      }
      return toAttrs(resourceGroup, name, observed!, yield* keysOf(resourceGroup, name, observed!));
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* searchClient;
      yield* ignoreNotFound(
        azure("services.delete", () => client.services.delete(output.resourceGroup, output.name)),
      );
    }),
  });
