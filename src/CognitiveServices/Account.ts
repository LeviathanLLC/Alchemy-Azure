import type { Account as SdkAccount, Identity } from "@azure/arm-cognitiveservices";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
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
import { listOwned } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { cognitiveClient } from "./Client.ts";

export interface AccountProps {
  /** Resource group to create the account in. Changing it replaces the account. */
  resourceGroup: string;
  /**
   * Name of the account: 2-63 letters, digits and hyphens. Generated when
   * omitted. Changing it replaces the account.
   */
  name?: string;
  /**
   * Location of the account. Model availability varies by region.
   * Changing it replaces the account.
   * @default the resource group's location
   */
  location?: string;
  /**
   * Kind of account: `AIServices` (Azure AI Foundry: OpenAI and other
   * models plus the AI services), `OpenAI`, or a single service such as
   * `TextAnalytics`. Changing it replaces the account.
   * @default "AIServices"
   */
  kind?: string;
  /** Pricing tier. @default "S0" */
  sku?: string;
  /**
   * Globally unique subdomain of the account's endpoint
   * (`https://<subdomain>.cognitiveservices.azure.com`); Entra ID auth
   * needs one. Changing it replaces the account.
   * @default the account name
   */
  customSubDomainName?: string;
  /** Allow access from public networks (subject to `networkAcls`). @default true */
  publicNetworkAccess?: boolean;
  /** Turn off API keys so callers must use Entra ID. @default false */
  disableLocalAuth?: boolean;
  /** Firewall rules for public network access. */
  networkAcls?: {
    /** @default "Allow" */
    defaultAction?: "Allow" | "Deny";
    /** Allowed IPv4 addresses or CIDR ranges. */
    ipRules?: string[];
  };
  /** Enable the system-assigned identity. @default false */
  systemAssignedIdentity?: boolean;
  /**
   * Deleted accounts are soft-deleted for 48 hours and keep their name and
   * subdomain reserved. Purge on delete to free them at once.
   * @default false
   */
  purgeOnDelete?: boolean;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface AccountAttributes {
  /** Name of the account. */
  name: string;
  /** ARM ID of the account: the scope for role assignments such as `CognitiveServicesOpenAIUser`. */
  accountId: string;
  /** Resource group of the account. */
  resourceGroup: string;
  /** Location of the account. */
  location: string;
  /** Kind of account. */
  kind: string;
  /** Pricing tier. */
  sku: string;
  /** Primary endpoint, e.g. `https://<subdomain>.cognitiveservices.azure.com/`. */
  endpoint: string;
  /** Endpoints by API (`OpenAI Language Model Instance API`, ...). */
  endpoints: Record<string, string>;
  /** The endpoint subdomain. */
  customSubDomainName: string;
  /** Object ID of the system-assigned identity, when enabled. */
  principalId: string | undefined;
  /** User tags. */
  tags: Record<string, string>;
}

export interface Account extends Resource<
  "Azure.CognitiveServices.Account",
  AccountProps,
  AccountAttributes,
  never,
  Providers
> {}

/**
 * An Azure AI services account (`Microsoft.CognitiveServices/accounts`):
 * Azure OpenAI and the other Azure AI models and services, billed per use.
 * Deploy models into it with `Azure.CognitiveServices.Deployment`.
 *
 * ### Creating an Account
 * **Example:** AI Services account that apps reach with Entra ID
 * ```typescript
 * const ai = yield* Azure.CognitiveServices.Account("ai", {
 *   resourceGroup,
 *   disableLocalAuth: true,
 * });
 * yield* Azure.Authorization.RoleAssignment("app-uses-ai", {
 *   scope: ai.accountId,
 *   roleDefinitionId: Azure.Authorization.BuiltInRole.CognitiveServicesOpenAIUser,
 *   principalId: identity.principalId,
 *   principalType: "ServicePrincipal",
 * });
 * ```
 *
 * @resource
 */
export const Account = Resource<Account>("Azure.CognitiveServices.Account");

// The name doubles as the endpoint subdomain: a DNS label, so 63 characters at most.
const accountName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 63, lowercase: true });

export const getAccount = (resourceGroup: string, name: string) =>
  Effect.flatMap(cognitiveClient, (client) =>
    orUndefinedIfNotFound(azure("accounts.get", () => client.accounts.get(resourceGroup, name))),
  );

const toAttrs = (resourceGroup: string, name: string, account: SdkAccount): AccountAttributes => ({
  name,
  accountId: account.id!,
  resourceGroup,
  location: account.location ?? "",
  kind: account.kind ?? "",
  sku: account.sku?.name ?? "",
  endpoint: account.properties?.endpoint ?? "",
  endpoints: { ...account.properties?.endpoints },
  customSubDomainName: account.properties?.customSubDomainName ?? "",
  principalId: account.identity?.principalId,
  tags: userTags(account.tags),
});

const identityFor = (system: boolean | undefined): Identity => ({ type: system ? "SystemAssigned" : "None" });

/** The mutable settings, as compared with what Azure reports. */
const settingsView = (account: SdkAccount) => ({
  sku: (account.sku?.name ?? "").toUpperCase(),
  publicNetworkAccess: (account.properties?.publicNetworkAccess ?? "Enabled") === "Enabled",
  disableLocalAuth: account.properties?.disableLocalAuth ?? false,
  defaultAction: account.properties?.networkAcls?.defaultAction ?? "Allow",
  ipRules: (account.properties?.networkAcls?.ipRules ?? []).map((r) => r.value).sort(),
  systemIdentity: (account.identity?.type ?? "None").includes("SystemAssigned"),
});

export const AccountProvider = () =>
  Provider.succeed(Account, {
    stables: ["name", "accountId", "resourceGroup", "location", "kind", "customSubDomainName"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, ["kind", "customSubDomainName"]);
    }),

    list: () =>
      listOwned("Microsoft.CognitiveServices/accounts", (r) =>
        getAccount(r.resourceGroup, r.name).pipe(Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o))),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* accountName(id, olds.name));
      const observed = yield* getAccount(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.CognitiveServices");
      const client = yield* cognitiveClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* accountName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const desired = {
        sku: (news.sku ?? "S0").toUpperCase(),
        publicNetworkAccess: news.publicNetworkAccess ?? true,
        disableLocalAuth: news.disableLocalAuth ?? false,
        defaultAction: news.networkAcls?.defaultAction ?? "Allow",
        ipRules: [...(news.networkAcls?.ipRules ?? [])].sort(),
        systemIdentity: news.systemAssignedIdentity ?? false,
      };
      const properties = {
        publicNetworkAccess: desired.publicNetworkAccess ? "Enabled" : "Disabled",
        disableLocalAuth: desired.disableLocalAuth,
        networkAcls: {
          defaultAction: desired.defaultAction,
          ipRules: desired.ipRules.map((value) => ({ value })),
          virtualNetworkRules: [] as never[],
        },
      } as const;

      // Observe.
      let observed = yield* getAccount(resourceGroup, name);
      if (observed === undefined) {
        // Ensure.
        const location = yield* resolveLocation(resourceGroup, news.location, output?.location);
        observed = yield* azure("accounts.create", () =>
          client.accounts.create(resourceGroup, name, {
            location,
            kind: news.kind ?? "AIServices",
            sku: { name: desired.sku },
            identity: identityFor(desired.systemIdentity),
            tags,
            properties: { ...properties, customSubDomainName: news.customSubDomainName ?? name },
          }),
        );
      } else if (JSON.stringify(settingsView(observed)) !== JSON.stringify(desired) || tagsDiffer(observed.tags, tags)) {
        // Sync.
        observed = yield* azure("accounts.update", () =>
          client.accounts.update(resourceGroup, name, {
            sku: { name: desired.sku },
            identity: identityFor(desired.systemIdentity),
            tags,
            properties,
          }),
        );
      }
      return toAttrs(resourceGroup, name, observed);
    }),

    delete: Effect.fn(function* ({ olds, output }) {
      const client = yield* cognitiveClient;
      yield* ignoreNotFound(
        azure("accounts.delete", () => client.accounts.delete(output.resourceGroup, output.name)),
      );
      if (olds?.purgeOnDelete) {
        yield* ignoreNotFound(
          azure("deletedAccounts.purge", () =>
            client.deletedAccounts.purge(output.location, output.resourceGroup, output.name),
          ),
        );
      }
    }),
  });
