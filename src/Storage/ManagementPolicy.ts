import type {
  ManagementPolicyBaseBlob,
  ManagementPolicyRule,
  ManagementPolicySnapShot,
  ManagementPolicyVersion,
} from "@azure/arm-storage";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, orUndefinedIfNotFound } from "../Arm.ts";
import { storageClient } from "../Clients.ts";
import type { Providers } from "../Providers.ts";
import { listNone } from "../internal/List.ts";
import { canonical, placementChanged } from "./internal/Child.ts";

/** One lifecycle rule: which blobs it matches and what happens to them. */
export interface LifecycleRule {
  /** Rule name, unique in the policy (letters, digits, up to 256 characters). */
  name: string;
  /** @default true */
  enabled?: boolean;
  /** Blob types the rule applies to. @default ["blockBlob"] */
  blobTypes?: Array<"blockBlob" | "appendBlob">;
  /** Blob name prefixes, starting with the container name: `"logs/"`, `"media/raw/"`. */
  prefixMatch?: string[];
  /** Blob index tag conditions, all of which must match. */
  blobIndexMatch?: Array<{ name: string; op: "=="; value: string }>;
  /** Actions on current blobs, e.g. `{ tierToCool: { daysAfterModificationGreaterThan: 30 } }`. */
  baseBlob?: ManagementPolicyBaseBlob;
  /** Actions on snapshots. */
  snapshot?: ManagementPolicySnapShot;
  /** Actions on previous versions (needs blob versioning). */
  version?: ManagementPolicyVersion;
}

export interface ManagementPolicyProps {
  /** Resource group of the storage account. Changing it replaces the policy. */
  resourceGroup: string;
  /** Name of the storage account. Changing it replaces the policy. */
  storageAccount: string;
  /** The account's lifecycle rules (at most 100). */
  rules: LifecycleRule[];
}

export interface ManagementPolicyAttributes {
  /** Always `default`: an account has one policy. */
  name: string;
  /** ARM ID of the policy. */
  policyId: string;
  /** Resource group of the storage account. */
  resourceGroup: string;
  /** Name of the storage account. */
  storageAccount: string;
  /** Names of the rules in the policy. */
  ruleNames: string[];
}

export interface ManagementPolicy extends Resource<
  "Azure.Storage.ManagementPolicy",
  ManagementPolicyProps,
  ManagementPolicyAttributes,
  never,
  Providers
> {}

/**
 * The lifecycle management policy of a storage account: rules that move
 * blobs to cooler tiers and delete them as they age.
 *
 * An account has a single policy, so this resource owns all of its rules: an
 * existing policy is adopted and its rules replaced with these. Deleting the
 * resource removes the policy (blobs are untouched).
 *
 * ### Creating a Lifecycle Policy
 * **Example:** Cool logs after 30 days, delete them after a year
 * ```typescript
 * yield* Azure.Storage.ManagementPolicy("lifecycle", {
 *   resourceGroup: account.resourceGroup,
 *   storageAccount: account.storageAccountName,
 *   rules: [
 *     {
 *       name: "age-out-logs",
 *       prefixMatch: ["logs/"],
 *       baseBlob: {
 *         tierToCool: { daysAfterModificationGreaterThan: 30 },
 *         delete: { daysAfterModificationGreaterThan: 365 },
 *       },
 *     },
 *   ],
 * });
 * ```
 *
 * @resource
 */
export const ManagementPolicy = Resource<ManagementPolicy>("Azure.Storage.ManagementPolicy");

const POLICY = "default";

const getPolicy = (resourceGroup: string, account: string) =>
  Effect.flatMap(storageClient, (client) =>
    orUndefinedIfNotFound(
      azure("managementPolicies.get", () => client.managementPolicies.get(resourceGroup, account, POLICY)),
    ),
  );

const toSdkRule = (rule: LifecycleRule): ManagementPolicyRule => ({
  name: rule.name,
  enabled: rule.enabled ?? true,
  type: "Lifecycle",
  definition: {
    actions: { baseBlob: rule.baseBlob, snapshot: rule.snapshot, version: rule.version },
    filters: {
      blobTypes: rule.blobTypes ?? ["blockBlob"],
      prefixMatch: rule.prefixMatch?.length ? rule.prefixMatch : undefined,
      blobIndexMatch: rule.blobIndexMatch?.length ? rule.blobIndexMatch : undefined,
    },
  },
});

/** Rules as comparable text: sorted by name, empty lists and unset fields dropped. */
const rulesView = (rules: ManagementPolicyRule[] | undefined) =>
  canonical(
    [...(rules ?? [])]
      .map((r) => ({
        name: r.name,
        enabled: r.enabled ?? true,
        actions: r.definition.actions,
        blobTypes: [...(r.definition.filters?.blobTypes ?? [])].sort(),
        prefixMatch: [...(r.definition.filters?.prefixMatch ?? [])].sort(),
        blobIndexMatch: r.definition.filters?.blobIndexMatch ?? [],
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  );

const toAttrs = (
  resourceGroup: string,
  account: string,
  policyId: string,
  rules: ManagementPolicyRule[] | undefined,
): ManagementPolicyAttributes => ({
  name: POLICY,
  policyId,
  resourceGroup,
  storageAccount: account,
  ruleNames: (rules ?? []).map((r) => r.name),
});

export const ManagementPolicyProvider = () =>
  Provider.succeed(ManagementPolicy, {
    stables: ["name", "policyId", "resourceGroup", "storageAccount"],

    diff: Effect.fn(function* ({ news, output }) {
      return output === undefined ? undefined : placementChanged(news, output);
    }),

    // Untagged child resource: deleted with its parent, nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const account = output?.storageAccount ?? olds.storageAccount;
      const observed = yield* getPolicy(resourceGroup, account);
      return observed === undefined
        ? undefined
        : toAttrs(resourceGroup, account, observed.id!, observed.policy?.rules);
    }),

    reconcile: Effect.fn(function* ({ news }) {
      const client = yield* storageClient;
      const { resourceGroup, storageAccount } = news;
      const rules = news.rules.map(toSdkRule);

      const observed = yield* getPolicy(resourceGroup, storageAccount);
      if (observed !== undefined && rulesView(observed.policy?.rules) === rulesView(rules)) {
        return toAttrs(resourceGroup, storageAccount, observed.id!, observed.policy?.rules);
      }
      // PUT replaces the whole policy.
      const policy = yield* azure("managementPolicies.createOrUpdate", () =>
        client.managementPolicies.createOrUpdate(resourceGroup, storageAccount, POLICY, { policy: { rules } }),
      );
      return toAttrs(resourceGroup, storageAccount, policy.id!, policy.policy?.rules ?? rules);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* storageClient;
      yield* ignoreNotFound(
        azure("managementPolicies.delete", () =>
          client.managementPolicies.delete(output.resourceGroup, output.storageAccount, POLICY),
        ),
      );
    }),
  });
