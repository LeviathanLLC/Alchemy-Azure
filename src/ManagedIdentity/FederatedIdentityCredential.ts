import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, hasCode, ignoreNotFound, orUndefinedIfNotFound, physicalName, retryWhile, sameName } from "../Arm.ts";
import { msiClient } from "../Clients.ts";
import type { Providers } from "../Providers.ts";
import { listNone } from "../internal/List.ts";

export interface FederatedIdentityCredentialProps {
  /** Resource group of the identity. Changing it replaces the credential. */
  resourceGroup: string;
  /** Name of the user-assigned identity. Changing it replaces the credential. */
  identityName: string;
  /** Name of the credential (3-120 characters). Generated when omitted. Changing it replaces the credential. */
  name?: string;
  /**
   * The token issuer: an AKS cluster's `oidcIssuerUrl`, or
   * `https://token.actions.githubusercontent.com` for GitHub Actions.
   */
  issuer: string;
  /**
   * The token subject, e.g. `system:serviceaccount:<namespace>:<account>`
   * for Kubernetes, or `repo:<owner>/<repo>:environment:<env>` for GitHub.
   */
  subject: string;
  /** @default ["api://AzureADTokenExchange"] */
  audiences?: string[];
}

export interface FederatedIdentityCredentialAttributes {
  /** Name of the credential. */
  name: string;
  /** ARM ID of the credential. */
  credentialId: string;
  /** Resource group of the identity. */
  resourceGroup: string;
  /** Name of the identity. */
  identityName: string;
}

export interface FederatedIdentityCredential extends Resource<
  "Azure.ManagedIdentity.FederatedIdentityCredential",
  FederatedIdentityCredentialProps,
  FederatedIdentityCredentialAttributes,
  never,
  Providers
> {}

/**
 * Lets tokens from an external OIDC issuer act as a user-assigned managed
 * identity (`Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials`):
 * AKS workload identity, GitHub Actions, or another cloud. No secrets are
 * involved. An identity can have up to 20 credentials.
 *
 * Credentials carry no tags, so an existing one with the same name is
 * adopted silently.
 *
 * ### Workload Identity on AKS
 * **Example:** Bind a service account to an identity
 * ```typescript
 * yield* Azure.ManagedIdentity.FederatedIdentityCredential("api", {
 *   resourceGroup: identity.resourceGroup,
 *   identityName: identity.name,
 *   issuer: cluster.oidcIssuerUrl,
 *   subject: "system:serviceaccount:default:api",
 * });
 * ```
 * Annotate the service account with
 * `azure.workload.identity/client-id: <identity.clientId>` and label pods
 * `azure.workload.identity/use: "true"`.
 *
 * @resource
 */
export const FederatedIdentityCredential = Resource<FederatedIdentityCredential>(
  "Azure.ManagedIdentity.FederatedIdentityCredential",
);

const credentialName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 120 });

const DEFAULT_AUDIENCES = ["api://AzureADTokenExchange"];

/** Azure rejects concurrent writes to one identity's credentials. */
const retryConcurrent = retryWhile(hasCode("ConcurrentFederatedIdentityCredentialsWritesForSingleManagedIdentity"));

const getCredential = (resourceGroup: string, identityName: string, name: string) =>
  Effect.flatMap(msiClient, (client) =>
    orUndefinedIfNotFound(
      azure("federatedIdentityCredentials.get", () =>
        client.federatedIdentityCredentials.get(resourceGroup, identityName, name),
      ),
    ),
  );

export const FederatedIdentityCredentialProvider = () =>
  Provider.succeed(FederatedIdentityCredential, {
    stables: ["name", "credentialId", "resourceGroup", "identityName"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      for (const [key, current] of [
        ["name", output.name],
        ["resourceGroup", output.resourceGroup],
        ["identityName", output.identityName],
      ] as const) {
        if (n[key] === undefined) continue;
        if (typeof n[key] !== "string" || !sameName(n[key] as string, current))
          // Issuer and subject pairs must be unique per identity: delete first.
          return { action: "replace", deleteFirst: true } as const;
      }
      return undefined;
    }),

    // Untagged child resource: deleted with its parent, nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const identityName = output?.identityName ?? olds.identityName;
      const name = output?.name ?? (yield* credentialName(id, olds.name));
      const observed = yield* getCredential(resourceGroup, identityName, name);
      return observed === undefined
        ? undefined
        : { name, credentialId: observed.id!, resourceGroup, identityName };
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* msiClient;
      const { resourceGroup, identityName, issuer, subject } = news;
      const name = news.name ?? output?.name ?? (yield* credentialName(id, undefined));
      const audiences = news.audiences ?? DEFAULT_AUDIENCES;

      let observed = yield* getCredential(resourceGroup, identityName, name);
      if (
        observed === undefined ||
        observed.issuer !== issuer ||
        observed.subject !== subject ||
        JSON.stringify([...(observed.audiences ?? [])].sort()) !== JSON.stringify([...audiences].sort())
      ) {
        observed = yield* azure("federatedIdentityCredentials.createOrUpdate", () =>
          client.federatedIdentityCredentials.createOrUpdate(resourceGroup, identityName, name, {
            issuer,
            subject,
            audiences,
          }),
        ).pipe(retryConcurrent);
      }
      return { name, credentialId: observed.id!, resourceGroup, identityName };
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* msiClient;
      yield* ignoreNotFound(
        azure("federatedIdentityCredentials.delete", () =>
          client.federatedIdentityCredentials.delete(output.resourceGroup, output.identityName, output.name),
        ),
      ).pipe(retryConcurrent);
    }),
  });
