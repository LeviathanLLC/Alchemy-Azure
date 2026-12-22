import type { DaprComponent as SdkDaprComponent, Secret } from "@azure/arm-appcontainers";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import { azure, ignoreNotFound, orUndefinedIfNotFound, physicalName, sameName } from "../Arm.ts";
import { containerAppsClient } from "../Clients.ts";
import { listNone } from "../internal/List.ts";
import { reveal } from "../internal/Redaction.ts";
import type { Providers } from "../Providers.ts";
import { parseEnvironmentId } from "./internal/Environment.ts";

/** A component secret: a value, or a Key Vault secret read with a managed identity. */
export type DaprSecretProps =
  | Redacted.Redacted<string>
  | string
  | {
      /** Versionless Key Vault secret URI (`secret.secretUri`). */
      keyVaultUrl: string;
      /** Managed identity of the environment that reads it: its ARM ID, or `"system"`. */
      identity: string;
    };

export interface DaprComponentProps {
  /** ARM ID of the Container Apps environment (`environment.environmentId`). Changing it replaces the component. */
  environmentId: string;
  /**
   * Component name, which apps use to address it (e.g. `"statestore"`):
   * lowercase letters, digits and `-`. Generated when omitted. Changing it
   * replaces the component.
   */
  name?: string;
  /** Component type, e.g. `"state.azure.blobstorage"`, `"pubsub.azure.servicebus.topics"`. */
  componentType: string;
  /** Component version. @default "v1" */
  version?: string;
  /**
   * Component metadata. A value of `{ secretRef: "name" }` reads one of
   * `secrets` (or of `secretStoreComponent`).
   */
  metadata?: Record<string, string | { secretRef: string }>;
  /** Secrets the metadata can reference. Names: lowercase letters, digits and `-`. */
  secrets?: Record<string, DaprSecretProps>;
  /** Name of a Dapr secret store component to resolve `secretRef`s from instead of `secrets`. */
  secretStoreComponent?: string;
  /** Dapr app IDs that may use the component. @default every app in the environment */
  scopes?: string[];
  /** Let apps start even if the component fails to initialize. @default false */
  ignoreErrors?: boolean;
  /** Initialization timeout, e.g. `"5s"`. */
  initTimeout?: string;
}

export interface DaprComponentAttributes {
  /** Name of the component. */
  name: string;
  /** Name of the component (alias of `name`). */
  componentName: string;
  /** ARM ID of the component. */
  componentId: string;
  /** ARM ID of the environment. */
  environmentId: string;
  /** Component type. */
  componentType: string;
}

export interface DaprComponent extends Resource<
  "Azure.ContainerApps.DaprComponent",
  DaprComponentProps,
  DaprComponentAttributes,
  never,
  Providers
> {}

/**
 * A Dapr component of a Container Apps environment
 * (`Microsoft.App/managedEnvironments/daprComponents`): a state store,
 * pub/sub broker, binding or secret store that Dapr-enabled apps in the
 * environment use by name. Components carry no tags, so an existing one with
 * the same name is adopted silently.
 *
 * ### Creating a Component
 * **Example:** Blob storage state store
 * ```typescript
 * yield* Azure.ContainerApps.DaprComponent("statestore", {
 *   environmentId: env.environmentId,
 *   name: "statestore",
 *   componentType: "state.azure.blobstorage",
 *   metadata: {
 *     accountName: account.storageAccountName,
 *     containerName: "state",
 *     accountKey: { secretRef: "account-key" },
 *   },
 *   secrets: { "account-key": Redacted.make(accountKey) },
 *   scopes: ["orders"],
 * });
 * ```
 *
 * @resource
 */
export const DaprComponent = Resource<DaprComponent>("Azure.ContainerApps.DaprComponent");

const componentName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 60, lowercase: true });

const getComponent = (resourceGroup: string, environment: string, name: string) =>
  Effect.flatMap(containerAppsClient, (client) =>
    orUndefinedIfNotFound(
      azure("daprComponents.get", () => client.daprComponents.get(resourceGroup, environment, name)),
    ),
  );

const isKeyVaultSecret = (v: DaprSecretProps): v is { keyVaultUrl: string; identity: string } =>
  typeof v === "object" && v !== null && "keyVaultUrl" in v;

const secretsBody = (secrets: DaprComponentProps["secrets"]): Secret[] =>
  Object.entries(secrets ?? {}).map(([name, v]) =>
    isKeyVaultSecret(v) ? { name, keyVaultUrl: v.keyVaultUrl, identity: v.identity } : { name, value: reveal(v) },
  );

const desiredBody = (news: DaprComponentProps): SdkDaprComponent => ({
  componentType: news.componentType,
  version: news.version ?? "v1",
  ignoreErrors: news.ignoreErrors ?? false,
  ...(news.initTimeout ? { initTimeout: news.initTimeout } : {}),
  ...(news.secretStoreComponent ? { secretStoreComponent: news.secretStoreComponent } : {}),
  secrets: secretsBody(news.secrets),
  metadata: Object.entries(news.metadata ?? {}).map(([name, v]) =>
    typeof v === "string" ? { name, value: v } : { name, secretRef: v.secretRef },
  ),
  scopes: news.scopes ?? [],
});

/** Everything but secret values, which a GET leaves out. */
const view = (c: SdkDaprComponent) => {
  const lower = (s: string | undefined) => s?.toLowerCase();
  return JSON.stringify({
    componentType: lower(c.componentType),
    version: c.version ?? "v1",
    ignoreErrors: c.ignoreErrors ?? false,
    initTimeout: c.initTimeout ?? null,
    secretStoreComponent: c.secretStoreComponent || null,
    secrets: (c.secrets ?? []).map((s) => [s.name, s.keyVaultUrl ?? null, lower(s.identity) ?? null]).sort(),
    metadata: (c.metadata ?? []).map((m) => [m.name, m.value ?? null, m.secretRef ?? null]).sort(),
    scopes: [...(c.scopes ?? [])].sort(),
  });
};

const toAttrs = (environmentId: string, name: string, c: SdkDaprComponent): DaprComponentAttributes => ({
  name,
  componentName: name,
  componentId: c.id!,
  environmentId,
  componentType: c.componentType ?? "",
});

export const DaprComponentProvider = () =>
  Provider.succeed(DaprComponent, {
    stables: ["name", "componentName", "componentId", "environmentId"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      for (const [key, current] of [
        ["name", output.name],
        ["environmentId", output.environmentId],
      ] as const) {
        if (n[key] === undefined || !isResolved(n[key])) continue;
        if (typeof n[key] !== "string" || !sameName(n[key] as string, current))
          return { action: "replace" } as const;
      }
      return undefined;
    }),

    // Untagged child of the environment: deleted with it, nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const environmentId = output?.environmentId ?? olds.environmentId;
      const { resourceGroup, name: environment } = parseEnvironmentId(environmentId);
      const name = output?.name ?? (yield* componentName(id, olds.name));
      const observed = yield* getComponent(resourceGroup, environment, name);
      return observed === undefined ? undefined : toAttrs(environmentId, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* containerAppsClient;
      const { environmentId } = news;
      const { resourceGroup, name: environment } = parseEnvironmentId(environmentId);
      const name = news.name ?? output?.name ?? (yield* componentName(id, undefined));
      const body = desiredBody(news);

      const observed = yield* getComponent(resourceGroup, environment, name);
      let inSync = observed !== undefined && view(observed) === view(body);
      // Secret values aren't in a GET: compare them through listSecrets.
      const literal = (body.secrets ?? []).filter((s) => s.value !== undefined);
      if (inSync && literal.length > 0) {
        const current = yield* azure("daprComponents.listSecrets", () =>
          client.daprComponents.listSecrets(resourceGroup, environment, name),
        );
        const values = new Map(current.value.map((s) => [s.name, s.value]));
        inSync = literal.every((s) => values.get(s.name!) === s.value);
      }
      if (inSync) return toAttrs(environmentId, name, observed!);

      const component = yield* azure("daprComponents.createOrUpdate", () =>
        client.daprComponents.createOrUpdate(resourceGroup, environment, name, body),
      );
      return toAttrs(environmentId, name, component);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* containerAppsClient;
      const { resourceGroup, name: environment } = parseEnvironmentId(output.environmentId);
      yield* ignoreNotFound(
        azure("daprComponents.delete", () => client.daprComponents.delete(resourceGroup, environment, output.name)),
      );
    }),
  });
