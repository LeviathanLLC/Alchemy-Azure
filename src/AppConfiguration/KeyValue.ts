import type { KeyValue as SdkKeyValue } from "@azure/arm-appconfiguration";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, orUndefinedIfNotFound, sameName } from "../Arm.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { appConfigurationClient } from "./Client.ts";

/** Content type App Configuration clients recognize as a Key Vault reference. */
export const KEY_VAULT_REFERENCE_CONTENT_TYPE = "application/vnd.microsoft.appconfig.keyvaultref+json;charset=utf-8";

export interface KeyValueProps {
  /** Resource group of the store. Changing it replaces the entry. */
  resourceGroup: string;
  /** Name of the store. Changing it replaces the entry. */
  store: string;
  /** The key, e.g. `"App:Greeting"`. Changing it replaces the entry. */
  key: string;
  /** Label, e.g. an environment name. Changing it replaces the entry. @default no label */
  label?: string;
  /** The value. Give either `value` or `keyVaultSecretUri`. */
  value?: string;
  /**
   * A Key Vault reference instead of a value: the secret's URI, e.g.
   * `https://my-vault.vault.azure.net/secrets/db-password`. Clients resolve
   * it with their own access to the vault.
   */
  keyVaultSecretUri?: string;
  /** Content type of `value`, e.g. `"application/json"`. Ignored for Key Vault references. */
  contentType?: string;
  /** Tags of the entry (App Configuration tags, not ARM tags). */
  tags?: Record<string, string>;
}

export interface KeyValueAttributes {
  /** The key. */
  key: string;
  /** The label, or `""` for none. */
  label: string;
  /** ARM ID of the entry. */
  keyValueId: string;
  /** Resource group of the store. */
  resourceGroup: string;
  /** Name of the store. */
  store: string;
}

export interface KeyValue extends Resource<
  "Azure.AppConfiguration.KeyValue",
  KeyValueProps,
  KeyValueAttributes,
  never,
  Providers
> {}

/**
 * A key-value in an App Configuration store, written through ARM: no
 * data-plane role is needed with the store's default
 * `armAuthenticationMode: "Local"`. Entries carry no ARM tags, so an
 * existing entry with the same key and label is adopted silently.
 *
 * ### Settings and Secrets
 * **Example:** A plain setting and a Key Vault reference
 * ```typescript
 * yield* Azure.AppConfiguration.KeyValue("greeting", {
 *   resourceGroup,
 *   store: config.storeName,
 *   key: "App:Greeting",
 *   label: "prod",
 *   value: "Hello",
 * });
 * yield* Azure.AppConfiguration.KeyValue("db-password", {
 *   resourceGroup,
 *   store: config.storeName,
 *   key: "App:DbPassword",
 *   keyVaultSecretUri: Output.interpolate`${vault.vaultUri}secrets/db-password`,
 * });
 * ```
 *
 * @resource
 */
export const KeyValue = Resource<KeyValue>("Azure.AppConfiguration.KeyValue");

/**
 * ARM name of an entry: `key` or `key$label`, with characters an ARM path
 * can't hold percent-encoded and `%` written as `~` (`/` is `~2F`).
 */
export const keyValueName = (key: string, label: string | undefined) => {
  const encode = (s: string) =>
    encodeURIComponent(s)
      .replace(/[!'()*~$.]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
      .replace(/%/g, "~");
  return label ? `${encode(key)}$${encode(label)}` : encode(key);
};

const getKeyValue = (resourceGroup: string, store: string, name: string) =>
  Effect.flatMap(appConfigurationClient, (client) =>
    orUndefinedIfNotFound(azure("keyValues.get", () => client.keyValues.get(resourceGroup, store, name))),
  );

const desiredKeyValue = (news: KeyValueProps): SdkKeyValue =>
  news.keyVaultSecretUri !== undefined
    ? {
        value: JSON.stringify({ uri: news.keyVaultSecretUri }),
        contentType: KEY_VAULT_REFERENCE_CONTENT_TYPE,
        tags: news.tags ?? {},
      }
    : { value: news.value ?? "", contentType: news.contentType ?? "", tags: news.tags ?? {} };

const view = (kv: SdkKeyValue) =>
  JSON.stringify({
    value: kv.value ?? "",
    contentType: kv.contentType ?? "",
    tags: Object.entries(kv.tags ?? {}).sort(([a], [b]) => a.localeCompare(b)),
  });

const toAttrs = (
  at: { resourceGroup: string; store: string; key: string; label?: string },
  kv: SdkKeyValue,
): KeyValueAttributes => ({
  key: at.key,
  label: at.label ?? "",
  keyValueId: kv.id!,
  resourceGroup: at.resourceGroup,
  store: at.store,
});

const replace = { action: "replace", deleteFirst: false } as const;

export const KeyValueProvider = () =>
  Provider.succeed(KeyValue, {
    stables: ["key", "label", "keyValueId", "resourceGroup", "store"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      for (const [key, current] of [
        ["resourceGroup", output.resourceGroup],
        ["store", output.store],
      ] as const) {
        if (n[key] === undefined) continue;
        if (typeof n[key] !== "string" || !sameName(n[key] as string, current)) return replace;
      }
      // Keys and labels are case-sensitive.
      if (n.key !== undefined && n.key !== output.key) return replace;
      if ((n.label ?? "") !== output.label) return replace;
      return undefined;
    }),

    // An entry of its store, deleted with it: nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ olds, output }) {
      const at = output ?? olds;
      const observed = yield* getKeyValue(at.resourceGroup, at.store, keyValueName(at.key, at.label || undefined));
      return observed === undefined ? undefined : toAttrs(at, observed);
    }),

    reconcile: Effect.fn(function* ({ news }) {
      const client = yield* appConfigurationClient;
      const { resourceGroup, store } = news;
      const name = keyValueName(news.key, news.label);
      const desired = desiredKeyValue(news);

      const observed = yield* getKeyValue(resourceGroup, store, name);
      if (observed !== undefined && view(observed) === view(desired)) return toAttrs(news, observed);

      const written = yield* azure("keyValues.createOrUpdate", () =>
        client.keyValues.createOrUpdate(resourceGroup, store, name, desired),
      );
      return toAttrs(news, written);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* appConfigurationClient;
      yield* ignoreNotFound(
        azure("keyValues.delete", () =>
          client.keyValues.beginDeleteAndWait(
            output.resourceGroup,
            output.store,
            keyValueName(output.key, output.label || undefined),
          ),
        ),
      );
    }),
  });
