import type { NamedValueContract } from "@azure/arm-apimanagement";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { azure, ignoreNotFound, orUndefinedIfNotFound, physicalName } from "../Arm.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { ANY_ETAG, apiManagementClient, retryBusy } from "./Client.ts";
import { childReplace, sortedLower } from "./internal.ts";

export interface NamedValueProps {
  /** Resource group of the service. Changing it replaces the named value. */
  resourceGroup: string;
  /** Name of the API Management service. Changing it replaces the named value. */
  serviceName: string;
  /** Named value ID: letters, digits, `-` and `_`. Generated when omitted. Changing it replaces it. */
  name?: string;
  /**
   * Name policies refer to it by, as `{{displayName}}`: letters, digits,
   * `.`, `-` and `_`. @default the named value ID
   */
  displayName?: string;
  /** The value. A `Redacted` value is stored as a secret. Exclusive with `keyVaultSecretUri`. */
  value?: string | Redacted.Redacted<string>;
  /** Store the value encrypted and hide it in the portal. @default true for a `Redacted` value or a Key Vault reference */
  secret?: boolean;
  /**
   * Key Vault secret to read the value from (versionless to follow
   * rotation). The service's identity needs `Key Vault Secrets User`.
   */
  keyVaultSecretUri?: string;
  /** Client ID of a user-assigned identity to read Key Vault with. Omitted: the system-assigned identity. */
  identityClientId?: string;
  /** Tags (labels for search in the portal, not ARM tags). */
  tags?: string[];
}

export interface NamedValueAttributes {
  /** Named value ID. */
  name: string;
  /** Name policies refer to, as `{{displayName}}`. */
  displayName: string;
  /** ARM ID of the named value. */
  namedValueId: string;
  /** Resource group of the service. */
  resourceGroup: string;
  /** Name of the API Management service. */
  serviceName: string;
}

export interface NamedValue extends Resource<
  "Azure.ApiManagement.NamedValue",
  NamedValueProps,
  NamedValueAttributes,
  never,
  Providers
> {}

/**
 * A named value (property) in an API Management service, referenced from
 * policies as `{{displayName}}`: a plain value, a secret, or a Key Vault
 * secret reference.
 *
 * ### Creating a Named Value
 * **Example:** Secret backend key used by a policy
 * ```typescript
 * yield* Azure.ApiManagement.NamedValue("backend-key", {
 *   resourceGroup: apim.resourceGroup,
 *   serviceName: apim.serviceName,
 *   displayName: "backend-key",
 *   value: Redacted.make(process.env.BACKEND_KEY!),
 * });
 * // policy: <set-header name="x-api-key"><value>{{backend-key}}</value></set-header>
 * ```
 *
 * @resource
 */
export const NamedValue = Resource<NamedValue>("Azure.ApiManagement.NamedValue");

const namedValueName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 80 });

const reveal = (value: string | Redacted.Redacted<string> | undefined) =>
  value === undefined ? undefined : typeof value === "string" ? value : Redacted.value(value);

const getNamedValue = (resourceGroup: string, service: string, name: string) =>
  Effect.flatMap(apiManagementClient, (client) =>
    orUndefinedIfNotFound(azure("namedValue.get", () => client.namedValue.get(resourceGroup, service, name))),
  );

const toAttrs = (resourceGroup: string, service: string, name: string, nv: NamedValueContract): NamedValueAttributes => ({
  name,
  displayName: nv.displayName ?? name,
  namedValueId: nv.id!,
  resourceGroup,
  serviceName: service,
});

export const NamedValueProvider = () =>
  Provider.succeed(NamedValue, {
    stables: ["name", "namedValueId", "resourceGroup", "serviceName"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined) return undefined;
      return childReplace(news, { name: output.name, resourceGroup: output.resourceGroup, serviceName: output.serviceName });
    }),

    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const service = output?.serviceName ?? olds.serviceName;
      const name = output?.name ?? (yield* namedValueName(id, olds.name));
      const observed = yield* getNamedValue(resourceGroup, service, name);
      return observed === undefined ? undefined : toAttrs(resourceGroup, service, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* apiManagementClient;
      const { resourceGroup, serviceName: service } = news;
      const name = news.name ?? output?.name ?? (yield* namedValueName(id, undefined));
      const displayName = news.displayName ?? name;
      const keyVault = news.keyVaultSecretUri;
      const secret = news.secret ?? (keyVault !== undefined || (news.value !== undefined && typeof news.value !== "string"));
      const value = reveal(news.value);
      const tags = news.tags ?? [];

      const observed = yield* getNamedValue(resourceGroup, service, name);
      let inSync =
        observed !== undefined &&
        observed.displayName === displayName &&
        (observed.secret ?? false) === secret &&
        sortedLower(observed.tags) === sortedLower(tags) &&
        (observed.keyVault?.secretIdentifier ?? undefined) === keyVault &&
        (keyVault === undefined || (observed.keyVault?.identityClientId ?? undefined) === news.identityClientId);
      if (inSync && keyVault === undefined) {
        // Secret values aren't returned by GET: read them with listValue (a read-only POST).
        const current = secret
          ? yield* azure("namedValue.listValue", () => client.namedValue.listValue(resourceGroup, service, name)).pipe(
              Effect.map((r) => r.value),
            )
          : observed!.value;
        inSync = (current ?? "") === (value ?? "");
      }
      if (inSync) return toAttrs(resourceGroup, service, name, observed!);

      const written = yield* azure("namedValue.createOrUpdate", () =>
        client.namedValue.beginCreateOrUpdateAndWait(resourceGroup, service, name, {
          displayName,
          secret,
          tags,
          ...(keyVault !== undefined
            ? {
                keyVault: {
                  secretIdentifier: keyVault,
                  ...(news.identityClientId ? { identityClientId: news.identityClientId } : {}),
                },
              }
            : { value: value ?? "" }),
        }),
      ).pipe(retryBusy);
      return toAttrs(resourceGroup, service, name, written);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* apiManagementClient;
      yield* ignoreNotFound(
        azure("namedValue.delete", () =>
          client.namedValue.delete(output.resourceGroup, output.serviceName, output.name, ANY_ETAG),
        ),
      ).pipe(retryBusy);
    }),
  });
