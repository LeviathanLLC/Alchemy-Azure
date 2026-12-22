import { CertificateClient } from "@azure/keyvault-certificates";
import { KeyClient } from "@azure/keyvault-keys";
import { SecretClient } from "@azure/keyvault-secrets";
import type { TokenCredential } from "@azure/core-auth";
import { createHash } from "node:crypto";
import * as Effect from "effect/Effect";
import { type AzureError, azure, hasCode, isNotFound, orUndefinedIfNotFound, retryWhile } from "../Arm.ts";
import { keyVaultClient } from "../Clients.ts";
import { azureEnvironment } from "../Environment.ts";

/**
 * Key Vault secrets, keys and certificates live in the vault's data plane
 * (`https://<vault>.vault.azure.net/`), not in ARM: these clients talk to it
 * with the deploying identity, which needs data-plane access to the vault
 * (see `grantDeployerAccess` on `Azure.KeyVault.Vault`).
 */
const cache = new WeakMap<TokenCredential, Map<string, unknown>>();

const cached = <C>(kind: string, vaultUri: string, make: (credential: TokenCredential, options: object) => C) =>
  Effect.map(azureEnvironment, (env) => {
    let byKey = cache.get(env.credential);
    if (byKey === undefined) {
      byKey = new Map();
      cache.set(env.credential, byKey);
    }
    const key = `${kind}/${vaultUri.toLowerCase()}`;
    let instance = byKey.get(key) as C | undefined;
    if (instance === undefined) {
      instance = make(env.credential, {
        ...(env.additionalPolicies?.length ? { additionalPolicies: [...env.additionalPolicies] } : {}),
      });
      byKey.set(key, instance);
    }
    return instance;
  });

export const secretClient = (vaultUri: string) =>
  cached("secrets", vaultUri, (credential, options) => new SecretClient(vaultUri, credential, options));

export const keyClient = (vaultUri: string) =>
  cached("keys", vaultUri, (credential, options) => new KeyClient(vaultUri, credential, options));

export const certificateClient = (vaultUri: string) =>
  cached("certificates", vaultUri, (credential, options) => new CertificateClient(vaultUri, credential, options));

/** Parse a vault ARM ID: `/subscriptions/<s>/resourceGroups/<g>/providers/Microsoft.KeyVault/vaults/<name>`. */
export const parseVaultId = (vaultId: string) => {
  const match = vaultId.match(/\/resourceGroups\/([^/]+)\/providers\/Microsoft\.KeyVault\/vaults\/([^/]+)$/i);
  if (!match) throw new Error(`Not a Key Vault resource ID: ${vaultId}`);
  return { resourceGroup: match[1]!, name: match[2]! };
};

/** The vault's data-plane URI, read from ARM (it differs per cloud). */
export const vaultUriOf = (vaultId: string) =>
  Effect.gen(function* () {
    const { resourceGroup, name } = parseVaultId(vaultId);
    const client = yield* keyVaultClient;
    const vault = yield* azure("vaults.get", () => client.vaults.get(resourceGroup, name));
    return vault.properties.vaultUri ?? `https://${name}.vault.azure.net/`;
  });

/** Versionless object URI: `https://<vault>.vault.azure.net/<kind>/<name>`. */
export const objectUri = (vaultUri: string, kind: "secrets" | "keys" | "certificates", name: string) =>
  `${vaultUri.replace(/\/$/, "")}/${kind}/${name}`;

/**
 * Run a data-plane call, waiting out a fresh role assignment: Key Vault
 * answers 403 until RBAC has propagated, which takes up to a few minutes.
 */
export const dataPlane = <A>(operation: string, f: () => PromiseLike<A>): Effect.Effect<A, AzureError> =>
  azure(operation, f).pipe(
    Effect.mapError((error) =>
      isAccessDenied(error)
        ? Object.assign(error, {
            message: `${error.message} — the deploying identity needs data-plane access to the vault: set grantDeployerAccess: true on Azure.KeyVault.Vault, or assign it e.g. Key Vault Secrets Officer.`,
          })
        : error,
    ),
    retryWhile(isAccessDenied, { times: 30, spacing: "10 seconds" }),
  );

/** A disabled object answers 403 too, but that is no permission problem. */
export const isDisabled = (error: AzureError) => error.statusCode === 403 && /disabled/i.test(error.message);

const isAccessDenied = (error: AzureError) => error.statusCode === 403 && !isDisabled(error);

/** `dataPlane` that maps not-found to `undefined`. */
export const dataPlaneOrUndefined = <A>(operation: string, f: () => PromiseLike<A>) =>
  orUndefinedIfNotFound(dataPlane(operation, f));

/** A deleted object still being purged or recovered answers 409 for a while. */
export const retryConflict = retryWhile(
  (error) => error.statusCode === 409 || hasCode("Conflict", "ObjectIsBeingDeleted")(error),
  { times: 30, spacing: "6 seconds" },
);

export const ignoreNotFoundData = <A, R>(effect: Effect.Effect<A, AzureError, R>) =>
  Effect.catchIf(Effect.asVoid(effect), isNotFound, () => Effect.void);

/** Compare optional dates given as ISO strings (desired) and `Date`s (observed). */
export const sameDate = (desired: string | undefined, observed: Date | undefined) =>
  desired === undefined ? observed === undefined : observed !== undefined && new Date(desired).getTime() === observed.getTime();

/** Tags with `undefined` entries dropped. */
export const cleanTags = (tags: Record<string, string> | undefined) =>
  Object.fromEntries(Object.entries(tags ?? {}).filter(([, v]) => v !== undefined)) as Record<string, string>;

export const sameTags = (a: Record<string, string> | undefined, b: Record<string, string> | undefined) => {
  const x = cleanTags(a);
  const y = cleanTags(b);
  return Object.keys(x).length === Object.keys(y).length && Object.entries(x).every(([k, v]) => y[k] === v);
};

/** A GUID derived from the inputs, for idempotent role-assignment names. */
export const stableGuid = (...parts: string[]) => {
  const hex = createHash("sha256").update(parts.join("|").toLowerCase()).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};
