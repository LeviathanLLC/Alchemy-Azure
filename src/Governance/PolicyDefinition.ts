import type { ParameterDefinitionsValue, PolicyDefinition as SdkPolicyDefinition } from "@azure/arm-policy";
import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, hasCode, ignoreNotFound, orUndefinedIfNotFound, physicalName, retryWhile } from "../Arm.ts";
import type { Providers } from "../Providers.ts";
import { isAlchemyManaged } from "../internal/List.ts";
import { policyClient } from "./Client.ts";
import { canonical, isOwnedMetadata, metadataMatches, ownedMetadata } from "./Metadata.ts";

export interface PolicyDefinitionProps {
  /** Definition name (at most 64 characters). Generated when omitted. Changing it replaces the definition. */
  name?: string;
  /** Display name shown in the portal. */
  displayName?: string;
  /** Description of the policy. */
  description?: string;
  /**
   * Which resources are evaluated: `All`, or `Indexed` for only those that
   * support tags and location. @default "All"
   */
  mode?: string;
  /** The rule: `{ if: {...}, then: { effect: "deny" } }`. */
  policyRule: Record<string, unknown>;
  /** Parameter definitions the rule refers to with `[parameters('name')]`. */
  parameters?: Record<string, ParameterDefinitionsValue>;
  /** Free-form metadata, e.g. `{ category: "Tags" }`. */
  metadata?: Record<string, unknown>;
}

export interface PolicyDefinitionAttributes {
  /** Name of the definition. */
  name: string;
  /** ARM ID of the definition: pass it to `PolicyAssignment.policyDefinitionId`. */
  policyDefinitionId: string;
}

export interface PolicyDefinition extends Resource<
  "Azure.Governance.PolicyDefinition",
  PolicyDefinitionProps,
  PolicyDefinitionAttributes,
  never,
  Providers
> {}

/**
 * A custom Azure Policy definition in the subscription
 * (`Microsoft.Authorization/policyDefinitions`). The deploying identity needs
 * `Microsoft.Authorization/policyDefinitions/write` (Owner or Resource Policy
 * Contributor). Definitions carry no tags: Alchemy's ownership markers are
 * kept in `metadata`, which also lets `alchemy unsafe nuke` find them.
 *
 * ### Defining a Policy
 * **Example:** Deny resources without a `costCenter` tag
 * ```typescript
 * const requireTag = yield* Azure.Governance.PolicyDefinition("require-cost-center", {
 *   displayName: "Require a costCenter tag",
 *   mode: "Indexed",
 *   policyRule: {
 *     if: { field: "tags['costCenter']", exists: "false" },
 *     then: { effect: "deny" },
 *   },
 * });
 * yield* Azure.Governance.PolicyAssignment("require-cost-center", {
 *   scope: group.resourceGroupId,
 *   policyDefinitionId: requireTag.policyDefinitionId,
 * });
 * ```
 *
 * @resource
 */
export const PolicyDefinition = Resource<PolicyDefinition>("Azure.Governance.PolicyDefinition");

const definitionName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 64 });

const getDefinition = (name: string) =>
  Effect.flatMap(policyClient, (client) =>
    orUndefinedIfNotFound(azure("policyDefinitions.get", () => client.policyDefinitions.get(name))),
  ).pipe(Effect.catchIf(hasCode("PolicyDefinitionNotFound"), () => Effect.succeed(undefined)));

const toAttrs = (name: string, def: SdkPolicyDefinition): PolicyDefinitionAttributes => ({
  name,
  policyDefinitionId: def.id!,
});

/**
 * The SDK's deserializer adds an empty `additionalProperties` to every
 * parameter's metadata (where it keeps unknown metadata keys): drop it.
 */
const parametersView = (parameters: Record<string, ParameterDefinitionsValue> | undefined) =>
  Object.fromEntries(
    Object.entries(parameters ?? {}).map(([name, p]) => {
      const { additionalProperties, ...metadata } = (p.metadata ?? {}) as Record<string, unknown> & {
        additionalProperties?: Record<string, unknown>;
      };
      const merged = { ...metadata, ...(additionalProperties ?? {}) };
      return [name, { ...p, ...(p.metadata ? { metadata: merged } : {}) }];
    }),
  );

const inSync = (observed: SdkPolicyDefinition, news: PolicyDefinitionProps, metadata: Record<string, unknown>) =>
  (observed.displayName ?? "") === (news.displayName ?? "") &&
  (observed.description ?? "") === (news.description ?? "") &&
  (observed.mode ?? "All").toLowerCase() === (news.mode ?? "All").toLowerCase() &&
  canonical(observed.policyRule) === canonical(news.policyRule) &&
  canonical(parametersView(observed.parameters)) === canonical(parametersView(news.parameters)) &&
  metadataMatches(observed.metadata, metadata);

export const PolicyDefinitionProvider = () =>
  Provider.succeed(PolicyDefinition, {
    stables: ["name", "policyDefinitionId"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      if (n.name !== undefined && isResolved(n.name) && (typeof n.name !== "string" || n.name !== output.name))
        return { action: "replace" } as const;
      return undefined;
    }),

    // Subscription-level, so not deleted with any resource group: list Alchemy's own for nuke.
    list: () =>
      Effect.gen(function* () {
        const client = yield* policyClient;
        const all = yield* orUndefinedIfNotFound(
          azure("policyDefinitions.list", async () => {
            const found: SdkPolicyDefinition[] = [];
            for await (const d of client.policyDefinitions.list({ filter: "policyType eq 'Custom'" })) found.push(d);
            return found;
          }),
        );
        return (all ?? [])
          .filter((d) => d.policyType === "Custom" && isAlchemyManaged(stringMetadata(d.metadata)))
          .map((d) => toAttrs(d.name!, d));
      }),

    read: Effect.fn(function* ({ id, olds, output }) {
      const name = output?.name ?? (yield* definitionName(id, olds.name));
      const observed = yield* getDefinition(name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(name, observed);
      return (yield* isOwnedMetadata(id, observed.metadata)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* policyClient;
      const name = news.name ?? output?.name ?? (yield* definitionName(id, undefined));
      const metadata = yield* ownedMetadata(id, news.metadata);
      const observed = yield* getDefinition(name);
      if (observed !== undefined && inSync(observed, news, metadata)) return toAttrs(name, observed);
      const def = yield* azure("policyDefinitions.createOrUpdate", () =>
        client.policyDefinitions.createOrUpdate(name, {
          policyType: "Custom",
          mode: news.mode ?? "All",
          displayName: news.displayName,
          description: news.description,
          policyRule: news.policyRule,
          parameters: news.parameters,
          metadata,
        }),
      );
      return toAttrs(name, def);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* policyClient;
      // Assignments of the definition, deleted just before, can take a moment to go.
      yield* ignoreNotFound(azure("policyDefinitions.delete", () => client.policyDefinitions.delete(output.name))).pipe(
        retryWhile(hasCode("PolicyDefinitionInUse", "InUse", "Conflict"), { times: 20, spacing: "10 seconds" }),
      );
    }),
  });

const stringMetadata = (metadata: unknown) =>
  Object.fromEntries(
    Object.entries((metadata ?? {}) as Record<string, unknown>).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
