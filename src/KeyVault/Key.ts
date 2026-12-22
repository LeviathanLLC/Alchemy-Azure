import type { KeyRotationPolicyProperties, KeyVaultKey } from "@azure/keyvault-keys";
import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { desiredTags, isOwned, physicalName, sameName, userTags } from "../Arm.ts";
import type { Providers } from "../Providers.ts";
import { listNone } from "../internal/List.ts";
import {
  dataPlane,
  dataPlaneOrUndefined,
  ignoreNotFoundData,
  keyClient,
  objectUri,
  retryConflict,
  sameDate,
  sameTags,
  vaultUriOf,
} from "./DataPlane.ts";

export type KeyOperation = "encrypt" | "decrypt" | "sign" | "verify" | "wrapKey" | "unwrapKey" | "import";

export interface KeyRotation {
  /** ISO 8601 duration a new version is valid for, e.g. `"P1Y"`. */
  expiresIn?: string;
  /** Rotate this long after a version is created, e.g. `"P90D"`. */
  rotateAfter?: string;
  /** Rotate this long before a version expires, e.g. `"P30D"` (needs `expiresIn`). */
  rotateBeforeExpiry?: string;
  /**
   * Emit a `KeyNearExpiry` Event Grid event this long before expiry, e.g.
   * `"P30D"`. Omitted: whatever Azure sets (it adds `"P30D"` by itself).
   */
  notifyBeforeExpiry?: string;
}

export interface KeyProps {
  /** ARM ID of the vault (`vault.vaultId`). Changing it replaces the key. */
  vaultId: string;
  /** Key name: 1-127 letters, digits and `-`. Generated when omitted. Changing it replaces the key. */
  name?: string;
  /** Key type. `-HSM` types need a premium vault. A change creates a new version. @default "RSA" */
  keyType?: "RSA" | "EC" | "RSA-HSM" | "EC-HSM";
  /** RSA key size in bits. A change creates a new version. @default 2048 */
  keySize?: 2048 | 3072 | 4096;
  /** Elliptic curve for EC keys. A change creates a new version. @default "P-256" */
  curve?: "P-256" | "P-384" | "P-521" | "P-256K";
  /** Permitted operations. @default every operation the key type supports */
  keyOps?: KeyOperation[];
  /** Whether the key can be used. @default true */
  enabled?: boolean;
  /** ISO 8601 expiry time. */
  expiresOn?: string;
  /** ISO 8601 time before which the key can't be used. */
  notBefore?: string;
  /** Automatic rotation. Omitted: the vault's policy is left as it is. */
  rotationPolicy?: KeyRotation;
  /** User tags. */
  tags?: Record<string, string>;
  /** Purge the key after deleting it instead of keeping it recoverable. @default false */
  purgeOnDelete?: boolean;
}

export interface KeyAttributes {
  /** Name of the key. */
  name: string;
  /** Name of the key (alias of `name`). */
  keyName: string;
  /** ARM ID of the vault. */
  vaultId: string;
  /** Data-plane URI of the vault. */
  vaultUri: string;
  /** Versionless key URI: customer-managed keys that follow rotation use it. */
  keyUri: string;
  /** URI of the current version. */
  versionedKeyUri: string;
  /** Current version. */
  version: string;
  /** Key type. */
  keyType: string;
  /** ARM ID of the key: use it as a role-assignment scope for this key alone. */
  keyResourceId: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface Key extends Resource<"Azure.KeyVault.Key", KeyProps, KeyAttributes, never, Providers> {}

/**
 * A Key Vault key (RSA or EC), e.g. for customer-managed encryption or
 * signing. Lives in the vault's data plane: the deploying identity needs
 * data-plane access to the vault, e.g. `grantDeployerAccess: true` on the
 * vault. Changing the type, size or curve creates a new version under the
 * same name; the versionless `keyUri` follows it.
 *
 * ### Creating a Key
 * **Example:** RSA key rotated every 90 days
 * ```typescript
 * const key = yield* Azure.KeyVault.Key("cmk", {
 *   vaultId: vault.vaultId,
 *   keySize: 3072,
 *   rotationPolicy: { expiresIn: "P1Y", rotateAfter: "P90D" },
 * });
 * ```
 *
 * @resource
 */
export const Key = Resource<Key>("Azure.KeyVault.Key");

const keyName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 127 });

const toAttrs = (vaultId: string, vaultUri: string, name: string, key: KeyVaultKey): KeyAttributes => ({
  name,
  keyName: name,
  vaultId,
  vaultUri,
  keyUri: objectUri(vaultUri, "keys", name),
  versionedKeyUri: key.id ?? `${objectUri(vaultUri, "keys", name)}/${key.properties.version}`,
  version: key.properties.version ?? "",
  keyType: String(key.keyType ?? key.key?.kty ?? ""),
  keyResourceId: `${vaultId}/keys/${name}`,
  tags: userTags(key.properties.tags),
});

const getKey = (vaultUri: string, name: string) =>
  Effect.flatMap(keyClient(vaultUri), (client) => dataPlaneOrUndefined("keys.get", () => client.getKey(name)));

const isEc = (type: string) => type.startsWith("EC");

/** Type, size and curve: what a new version is needed for. */
const shapeView = (news: KeyProps) => {
  const keyType = news.keyType ?? "RSA";
  return isEc(keyType)
    ? { keyType, curve: news.curve ?? "P-256" }
    : { keyType, keySize: news.keySize ?? 2048 };
};

const observedShape = (key: KeyVaultKey) => {
  const keyType = String(key.keyType ?? key.key?.kty ?? "");
  return isEc(keyType)
    ? { keyType, curve: key.key?.crv }
    : { keyType, keySize: (key.key?.n?.length ?? 0) * 8 };
};

const sameShape = (a: object, b: object) => JSON.stringify(a) === JSON.stringify(b);

const sortedOps = (ops: readonly string[] | undefined) => [...(ops ?? [])].sort().join(",");

const desiredRotation = (rotation: KeyRotation): KeyRotationPolicyProperties => ({
  ...(rotation.expiresIn ? { expiresIn: rotation.expiresIn } : {}),
  lifetimeActions: [
    ...(rotation.rotateAfter ? [{ action: "Rotate" as const, timeAfterCreate: rotation.rotateAfter }] : []),
    ...(rotation.rotateBeforeExpiry ? [{ action: "Rotate" as const, timeBeforeExpiry: rotation.rotateBeforeExpiry }] : []),
    ...(rotation.notifyBeforeExpiry ? [{ action: "Notify" as const, timeBeforeExpiry: rotation.notifyBeforeExpiry }] : []),
  ],
});

const rotationView = (policy: KeyRotationPolicyProperties | undefined) => ({
  expiresIn: policy?.expiresIn?.toUpperCase() ?? "",
  actions: (policy?.lifetimeActions ?? [])
    .map((a) => `${String(a.action).toLowerCase()}:${a.timeAfterCreate?.toUpperCase() ?? ""}:${a.timeBeforeExpiry?.toUpperCase() ?? ""}`)
    .sort(),
});

export const KeyProvider = () =>
  Provider.succeed(Key, {
    stables: ["name", "keyName", "vaultId", "vaultUri", "keyUri", "keyResourceId"],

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

    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const vaultId = output?.vaultId ?? olds.vaultId;
      const vaultUri = output?.vaultUri ?? (yield* vaultUriOf(vaultId));
      const name = output?.name ?? (yield* keyName(id, olds.name));
      const observed = yield* getKey(vaultUri, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(vaultId, vaultUri, name, observed);
      return (yield* isOwned(id, observed.properties.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const { vaultId } = news;
      const vaultUri = output?.vaultUri ?? (yield* vaultUriOf(vaultId));
      const name = news.name ?? output?.name ?? (yield* keyName(id, undefined));
      const client = yield* keyClient(vaultUri);
      const tags = yield* desiredTags(id, news.tags);
      const shape = shapeView(news);
      const properties = {
        enabled: news.enabled ?? true,
        expiresOn: news.expiresOn === undefined ? undefined : new Date(news.expiresOn),
        notBefore: news.notBefore === undefined ? undefined : new Date(news.notBefore),
        tags,
        ...(news.keyOps ? { keyOps: news.keyOps } : {}),
      };

      let observed = yield* getKey(vaultUri, name);
      if (observed === undefined) {
        const deleted = yield* dataPlaneOrUndefined("keys.getDeleted", () => client.getDeletedKey(name));
        if (deleted !== undefined) {
          yield* dataPlane("keys.recover", async () => (await client.beginRecoverDeletedKey(name)).pollUntilDone());
          observed = yield* getKey(vaultUri, name);
        }
      }

      if (observed === undefined || !sameShape(observedShape(observed), shape)) {
        observed = yield* dataPlane("keys.create", () =>
          client.createKey(name, shape.keyType, {
            ...properties,
            ...("keySize" in shape ? { keySize: shape.keySize } : { curve: shape.curve }),
          }),
        ).pipe(retryConflict);
      } else {
        const current = observed.properties;
        const differs =
          (current.enabled ?? true) !== properties.enabled ||
          !sameDate(news.expiresOn, current.expiresOn) ||
          !sameDate(news.notBefore, current.notBefore) ||
          !sameTags(current.tags, tags) ||
          (news.keyOps !== undefined && sortedOps(observed.keyOperations) !== sortedOps(news.keyOps));
        if (differs) {
          observed = yield* dataPlane("keys.updateProperties", () =>
            client.updateKeyProperties(name, current.version!, properties),
          );
        }
      }

      if (news.rotationPolicy !== undefined) {
        const desired = desiredRotation(news.rotationPolicy);
        const policy = yield* dataPlane("keys.getRotationPolicy", () => client.getKeyRotationPolicy(name));
        // Azure adds a "Notify 30 days before expiry" action when the policy has none.
        const observed = rotationView(policy);
        const wanted = rotationView(desired);
        if (news.rotationPolicy.notifyBeforeExpiry === undefined) {
          observed.actions = observed.actions.filter((a) => !a.startsWith("notify:"));
        }
        if (JSON.stringify(observed) !== JSON.stringify(wanted)) {
          yield* dataPlane("keys.updateRotationPolicy", () => client.updateKeyRotationPolicy(name, desired));
        }
      }
      return toAttrs(vaultId, vaultUri, name, observed);
    }),

    delete: Effect.fn(function* ({ olds, output }) {
      const client = yield* keyClient(output.vaultUri);
      yield* ignoreNotFoundData(
        dataPlane("keys.delete", async () => (await client.beginDeleteKey(output.name)).pollUntilDone()),
      );
      if (olds?.purgeOnDelete) {
        yield* ignoreNotFoundData(dataPlane("keys.purge", () => client.purgeDeletedKey(output.name)).pipe(retryConflict));
      }
    }),
  });
