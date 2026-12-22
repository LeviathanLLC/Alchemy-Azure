import type { SecretProperties } from "@azure/keyvault-secrets";
import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { desiredTags, isOwned, physicalName, sameName, userTags } from "../Arm.ts";
import type { Providers } from "../Providers.ts";
import { listNone } from "../internal/List.ts";
import {
  dataPlane,
  dataPlaneOrUndefined,
  ignoreNotFoundData,
  isDisabled,
  objectUri,
  retryConflict,
  sameDate,
  sameTags,
  secretClient,
  vaultUriOf,
} from "./DataPlane.ts";

export interface SecretProps {
  /** ARM ID of the vault (`vault.vaultId`). Changing it replaces the secret. */
  vaultId: string;
  /**
   * Secret name: 1-127 letters, digits and `-`. Generated when omitted.
   * Changing it replaces the secret.
   */
  name?: string;
  /** The secret value. A change writes a new version. */
  value: Redacted.Redacted<string> | string;
  /** Content type hint, e.g. `"text/plain"` or `"application/json"`. */
  contentType?: string;
  /** Whether the secret can be read. @default true */
  enabled?: boolean;
  /** ISO 8601 expiry time. */
  expiresOn?: string;
  /** ISO 8601 time before which the secret can't be read. */
  notBefore?: string;
  /** User tags (Key Vault allows 15 in all; Alchemy uses 3). */
  tags?: Record<string, string>;
  /**
   * Purge the secret after deleting it, freeing its name at once instead of
   * keeping it recoverable for the vault's soft-delete retention period.
   * Has no effect with purge protection on.
   * @default false
   */
  purgeOnDelete?: boolean;
}

export interface SecretAttributes {
  /** Name of the secret. */
  name: string;
  /** Name of the secret (alias of `name`). */
  secretName: string;
  /** ARM ID of the vault. */
  vaultId: string;
  /** Data-plane URI of the vault. */
  vaultUri: string;
  /**
   * Versionless secret URI, always the latest version: use it in App Service
   * Key Vault references, `@Microsoft.KeyVault(SecretUri=...)`.
   */
  secretUri: string;
  /** URI of the current version. */
  versionedSecretUri: string;
  /** Current version. */
  version: string;
  /** ARM ID of the secret: use it as a role-assignment scope for this secret alone. */
  secretResourceId: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface Secret extends Resource<
  "Azure.KeyVault.Secret",
  SecretProps,
  SecretAttributes,
  never,
  Providers
> {}

/**
 * A Key Vault secret. Lives in the vault's data plane: the deploying identity
 * needs data-plane access to the vault, e.g. `grantDeployerAccess: true` on
 * the vault. A value change writes a new version; other changes update the
 * current one. Deleted secrets stay recoverable for the vault's retention
 * period, and a secret recreated under a deleted name is recovered first.
 *
 * ### Creating a Secret
 * **Example:** Database password an app reads through a Key Vault reference
 * ```typescript
 * const vault = yield* Azure.KeyVault.Vault("kv", {
 *   resourceGroup: group.resourceGroupName,
 *   grantDeployerAccess: true,
 * });
 * const dbPassword = yield* Azure.KeyVault.Secret("db-password", {
 *   vaultId: vault.vaultId,
 *   value: Redacted.make(process.env.DB_PASSWORD!),
 * });
 * // App setting: Output.interpolate`@Microsoft.KeyVault(SecretUri=${dbPassword.secretUri})`
 * ```
 *
 * @resource
 */
export const Secret = Resource<Secret>("Azure.KeyVault.Secret");

const secretName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 127 });

const reveal = (value: Redacted.Redacted<string> | string) => (typeof value === "string" ? value : Redacted.value(value));

const toAttrs = (vaultId: string, vaultUri: string, name: string, secret: { properties: SecretProperties }): SecretAttributes => ({
  name,
  secretName: name,
  vaultId,
  vaultUri,
  secretUri: objectUri(vaultUri, "secrets", name),
  versionedSecretUri: secret.properties.id ?? `${objectUri(vaultUri, "secrets", name)}/${secret.properties.version}`,
  version: secret.properties.version ?? "",
  secretResourceId: `${vaultId}/secrets/${name}`,
  tags: userTags(secret.properties.tags),
});

interface Observed {
  readonly properties: SecretProperties;
  /** Undefined when the secret is disabled: Key Vault won't return its value. */
  readonly value: string | undefined;
}

/** The current version: its value, or for a disabled secret its properties alone. */
const getSecret = (vaultUri: string, name: string, knownVersion?: string) =>
  Effect.gen(function* () {
    const client = yield* secretClient(vaultUri);
    const secret = yield* dataPlaneOrUndefined("secrets.get", () => client.getSecret(name)).pipe(
      Effect.catchIf(isDisabled, () => Effect.succeed("disabled" as const)),
    );
    if (secret === undefined) return undefined;
    if (secret !== "disabled") return { properties: secret.properties, value: secret.value } as Observed;
    const versions = yield* dataPlane("secrets.listVersions", async () => {
      const all: SecretProperties[] = [];
      for await (const v of client.listPropertiesOfSecretVersions(name)) all.push(v);
      return all;
    });
    // The newest version is the current one. Creation times have one-second resolution:
    // on a tie, prefer the version this resource wrote last.
    const created = (v: SecretProperties) => v.createdOn?.getTime() ?? 0;
    const newest = Math.max(...versions.map(created));
    const candidates = versions.filter((v) => created(v) === newest);
    const current = candidates.find((v) => v.version === knownVersion) ?? candidates[0];
    return current === undefined ? undefined : ({ properties: current, value: undefined } as Observed);
  });

/** Recover a soft-deleted secret of the same name, so it can be written again. */
const recoverIfDeleted = (vaultUri: string, name: string) =>
  Effect.gen(function* () {
    const client = yield* secretClient(vaultUri);
    const deleted = yield* dataPlaneOrUndefined("secrets.getDeleted", () => client.getDeletedSecret(name));
    if (deleted === undefined) return;
    yield* dataPlane("secrets.recover", async () => (await client.beginRecoverDeletedSecret(name)).pollUntilDone());
  });

export const SecretProvider = () =>
  Provider.succeed(Secret, {
    stables: ["name", "secretName", "vaultId", "vaultUri", "secretUri", "secretResourceId"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      for (const [key, current] of [
        ["name", output.name],
        ["vaultId", output.vaultId],
      ] as const) {
        if (n[key] === undefined || !isResolved(n[key])) continue;
        if (typeof n[key] !== "string" || !sameName(n[key] as string, current)) return { action: "replace" } as const;
      }
      return undefined;
    }),

    // Lives in the vault's data plane: deleted with the vault, nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const vaultId = output?.vaultId ?? olds.vaultId;
      const vaultUri = output?.vaultUri ?? (yield* vaultUriOf(vaultId));
      const name = output?.name ?? (yield* secretName(id, olds.name));
      const observed = yield* getSecret(vaultUri, name, output?.version);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(vaultId, vaultUri, name, observed);
      return (yield* isOwned(id, observed.properties.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, olds, output }) {
      const { vaultId } = news;
      const vaultUri = output?.vaultUri ?? (yield* vaultUriOf(vaultId));
      const name = news.name ?? output?.name ?? (yield* secretName(id, undefined));
      const client = yield* secretClient(vaultUri);
      const tags = yield* desiredTags(id, news.tags);
      const value = reveal(news.value);
      const properties = {
        enabled: news.enabled ?? true,
        contentType: news.contentType,
        expiresOn: news.expiresOn === undefined ? undefined : new Date(news.expiresOn),
        notBefore: news.notBefore === undefined ? undefined : new Date(news.notBefore),
        tags,
      };

      const observed = yield* getSecret(vaultUri, name, output?.version);
      if (observed === undefined) yield* recoverIfDeleted(vaultUri, name);

      // A disabled secret's value can't be read back: compare with the last deployed one instead.
      const valueDiffers =
        observed === undefined ||
        (observed.value !== undefined
          ? observed.value !== value
          : olds?.value === undefined || reveal(olds.value) !== value);
      if (valueDiffers) {
        const written = yield* dataPlane("secrets.set", () => client.setSecret(name, value, properties)).pipe(
          retryConflict,
        );
        return toAttrs(vaultId, vaultUri, name, written);
      }

      const current = observed.properties;
      const propsDiffer =
        (current.enabled ?? true) !== properties.enabled ||
        (current.contentType ?? undefined) !== (properties.contentType ?? undefined) ||
        !sameDate(news.expiresOn, current.expiresOn) ||
        !sameDate(news.notBefore, current.notBefore) ||
        !sameTags(current.tags, tags);
      if (!propsDiffer) return toAttrs(vaultId, vaultUri, name, observed);
      const updated = yield* dataPlane("secrets.updateProperties", () =>
        client.updateSecretProperties(name, current.version!, properties),
      );
      return toAttrs(vaultId, vaultUri, name, { properties: updated });
    }),

    delete: Effect.fn(function* ({ olds, output }) {
      const client = yield* secretClient(output.vaultUri);
      yield* ignoreNotFoundData(
        dataPlane("secrets.delete", async () => (await client.beginDeleteSecret(output.name)).pollUntilDone()),
      );
      if (olds?.purgeOnDelete) {
        yield* ignoreNotFoundData(
          dataPlane("secrets.purge", () => client.purgeDeletedSecret(output.name)).pipe(retryConflict),
        );
      }
    }),
  });
