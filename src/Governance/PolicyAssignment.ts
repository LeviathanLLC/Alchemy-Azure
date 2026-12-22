import type { PolicyAssignment as SdkPolicyAssignment } from "@azure/arm-policy";
import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, orUndefinedIfNotFound, physicalName, resolveLocation, resourceGroupOf } from "../Arm.ts";
import { azureEnvironment } from "../Environment.ts";
import type { Providers } from "../Providers.ts";
import { identityDiff } from "../internal/IdentityDiff.ts";
import { listNone } from "../internal/List.ts";
import { policyClient, scopePath } from "./Client.ts";
import { canonical, isOwnedMetadata, metadataMatches, ownedMetadata } from "./Metadata.ts";

export interface PolicyAssignmentProps {
  /**
   * ARM ID the policy applies to: a management group, subscription, resource
   * group or resource. Changing it replaces the assignment.
   */
  scope: string;
  /**
   * Policy definition or initiative (policy set definition) to assign: a
   * built-in one (`/providers/Microsoft.Authorization/policyDefinitions/<guid>`)
   * or a custom one (`definition.policyDefinitionId`). Changing it replaces
   * the assignment.
   */
  policyDefinitionId: string;
  /**
   * Assignment name: at most 64 characters (24 at management group scope).
   * Generated when omitted. Changing it replaces the assignment.
   */
  name?: string;
  /** Display name shown in the portal. */
  displayName?: string;
  /** Description of the assignment. */
  description?: string;
  /** Values for the definition's parameters, e.g. `{ listOfAllowedLocations: ["eastus2"] }`. */
  parameters?: Record<string, unknown>;
  /** `DoNotEnforce` evaluates compliance without denying requests. @default "Default" */
  enforcementMode?: "Default" | "DoNotEnforce";
  /** ARM IDs inside the scope the policy doesn't apply to. */
  notScopes?: string[];
  /** Messages shown when a resource is denied or non-compliant. */
  nonComplianceMessages?: Array<{ message: string; policyDefinitionReferenceId?: string }>;
  /**
   * Give the assignment a system-assigned identity, which `deployIfNotExists`
   * and `modify` policies need to remediate. Grant it roles with
   * `RoleAssignment` and `principalId`.
   * @default false
   */
  systemAssignedIdentity?: boolean;
  /**
   * Location of the identity. Changing it replaces the assignment.
   * @default the resource group's location, else the stack default
   */
  location?: string;
  /** Free-form metadata. */
  metadata?: Record<string, unknown>;
}

export interface PolicyAssignmentAttributes {
  /** Name of the assignment. */
  name: string;
  /** ARM ID of the assignment. */
  policyAssignmentId: string;
  /** Scope of the assignment. */
  scope: string;
  /** Assigned definition. */
  policyDefinitionId: string;
  /** Object ID of the system-assigned identity, if any. */
  principalId: string | undefined;
  /** Location of the identity, if any. */
  location: string | undefined;
}

export interface PolicyAssignment extends Resource<
  "Azure.Governance.PolicyAssignment",
  PolicyAssignmentProps,
  PolicyAssignmentAttributes,
  never,
  Providers
> {}

/**
 * An Azure Policy assignment (`Microsoft.Authorization/policyAssignments`):
 * applies a policy definition or initiative at a scope. The deploying
 * identity needs `Microsoft.Authorization/policyAssignments/write` (Owner or
 * Resource Policy Contributor). Assignments carry no tags: Alchemy's
 * ownership markers are kept in `metadata`.
 *
 * ### Assigning a Policy
 * **Example:** Only allow resources in two regions in a resource group
 * ```typescript
 * yield* Azure.Governance.PolicyAssignment("allowed-locations", {
 *   scope: group.resourceGroupId,
 *   // Built-in "Allowed locations"
 *   policyDefinitionId: "/providers/Microsoft.Authorization/policyDefinitions/e56962a6-4747-49cd-b67b-bf8b01975c4c",
 *   parameters: { listOfAllowedLocations: ["eastus2", "centralus"] },
 *   nonComplianceMessages: [{ message: "Deploy to eastus2 or centralus only." }],
 * });
 * ```
 *
 * @resource
 */
export const PolicyAssignment = Resource<PolicyAssignment>("Azure.Governance.PolicyAssignment");

const isManagementGroup = (scope: string) => /^\/providers\/Microsoft\.Management\/managementGroups\//i.test(scope);

const assignmentName = (id: string, name: string | undefined, scope: string) =>
  physicalName(id, name, { maxLength: isManagementGroup(scope) ? 24 : 64 });

const getAssignment = (scope: string, name: string) =>
  Effect.flatMap(policyClient, (client) =>
    orUndefinedIfNotFound(azure("policyAssignments.get", () => client.policyAssignments.get(scopePath(scope), name))),
  );

const toAttrs = (scope: string, name: string, a: SdkPolicyAssignment): PolicyAssignmentAttributes => ({
  name,
  policyAssignmentId: a.id!,
  scope,
  policyDefinitionId: a.policyDefinitionId!,
  principalId: a.identity?.principalId,
  location: a.location,
});

const sameText = (a: string | undefined, b: string | undefined) => (a ?? "") === (b ?? "");
const lowerSorted = (values: readonly string[] | undefined) => [...(values ?? [])].map((v) => v.toLowerCase()).sort();

const parameterValues = (parameters: Record<string, unknown> | undefined) =>
  Object.fromEntries(Object.entries(parameters ?? {}).map(([k, value]) => [k, { value }]));

const inSync = (observed: SdkPolicyAssignment, news: PolicyAssignmentProps, metadata: Record<string, unknown>) =>
  sameText(observed.displayName, news.displayName) &&
  sameText(observed.description, news.description) &&
  (observed.enforcementMode ?? "Default") === (news.enforcementMode ?? "Default") &&
  canonical(lowerSorted(observed.notScopes)) === canonical(lowerSorted(news.notScopes)) &&
  canonical(
    Object.fromEntries(Object.entries(observed.parameters ?? {}).map(([k, v]) => [k, v.value])),
  ) === canonical(news.parameters ?? {}) &&
  canonical(
    (observed.nonComplianceMessages ?? []).map((m) => ({
      message: m.message,
      policyDefinitionReferenceId: m.policyDefinitionReferenceId ?? undefined,
    })),
  ) === canonical((news.nonComplianceMessages ?? []).map((m) => ({ message: m.message, policyDefinitionReferenceId: m.policyDefinitionReferenceId }))) &&
  (observed.identity?.type === "SystemAssigned") === (news.systemAssignedIdentity ?? false) &&
  metadataMatches(observed.metadata, metadata);

const STABLES = ["name", "policyAssignmentId", "scope", "policyDefinitionId", "location"];

export const PolicyAssignmentProvider = () =>
  Provider.succeed(PolicyAssignment, {
    stables: STABLES as Array<keyof PolicyAssignmentAttributes>,

    diff: Effect.fn(function* ({ news, olds, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      for (const [key, current] of [
        ["scope", output.scope],
        ["policyDefinitionId", output.policyDefinitionId],
        ["name", output.name],
        ["location", output.location],
      ] as const) {
        if (n[key] === undefined || !isResolved(n[key])) continue;
        // Only an assignment with an identity has a location.
        if (key === "location" && current === undefined) continue;
        if (typeof n[key] !== "string" || (n[key] as string).toLowerCase() !== (current ?? "").toLowerCase())
          return { action: "replace" } as const;
      }
      return identityDiff(news, olds, STABLES);
    }),

    // Assignments carry no tags; those at a resource group or resource scope go with it.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const scope = output?.scope ?? olds.scope;
      const name = output?.name ?? (yield* assignmentName(id, olds.name, scope));
      const observed = yield* getAssignment(scope, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(scope, name, observed);
      return (yield* isOwnedMetadata(id, observed.metadata)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* policyClient;
      const { scope } = news;
      const name = news.name ?? output?.name ?? (yield* assignmentName(id, undefined, scope));
      const metadata = yield* ownedMetadata(id, news.metadata);

      const observed = yield* getAssignment(scope, name);
      if (observed !== undefined && inSync(observed, news, metadata)) return toAttrs(scope, name, observed);

      const identity = news.systemAssignedIdentity ?? false;
      const location = identity
        ? news.location ??
          output?.location ??
          (resourceGroupOf(scope)
            ? yield* resolveLocation(resourceGroupOf(scope)!, undefined, undefined)
            : (yield* azureEnvironment).location)
        : undefined;
      const assignment = yield* azure("policyAssignments.create", () =>
        client.policyAssignments.create(scopePath(scope), name, {
          policyDefinitionId: news.policyDefinitionId,
          displayName: news.displayName,
          description: news.description,
          parameters: parameterValues(news.parameters),
          enforcementMode: news.enforcementMode ?? "Default",
          notScopes: news.notScopes ?? [],
          nonComplianceMessages: news.nonComplianceMessages ?? [],
          metadata,
          ...(identity ? { identity: { type: "SystemAssigned" as const }, location } : {}),
        }),
      );
      return toAttrs(scope, name, assignment);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* policyClient;
      yield* ignoreNotFound(
        azure("policyAssignments.delete", () => client.policyAssignments.delete(scopePath(output.scope), output.name)),
      );
    }),
  });
