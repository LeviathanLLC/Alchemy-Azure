import type { Container, EnvironmentVar, ManagedServiceIdentity, RegistryCredentials, Secret } from "@azure/arm-appcontainers";
import type * as Redacted from "effect/Redacted";
import { reveal } from "../../internal/Redaction.ts";
import { secretDigest } from "../../internal/SecretDigest.ts";

/**
 * Container, secret, registry and identity handling shared by container apps
 * and jobs: the ARM body from props, and a normalized view of what ARM
 * returns, so desired and observed compare equal when in sync.
 */

export interface ContainerProps {
  /** Container name. @default "main" for the first container */
  name?: string;
  /** Image reference, e.g. `mcr.microsoft.com/k8se/quickstart:latest`. */
  image: string;
  /** Overrides the image's entrypoint. */
  command?: string[];
  /** Arguments to the entrypoint. */
  args?: string[];
  /**
   * Environment variables. A value of `{ secretRef: "name" }` reads one of
   * the app's `secrets`; `undefined` values are left out.
   */
  env?: Record<string, string | undefined | { secretRef: string }>;
  /** vCPUs, e.g. `0.25`, `0.5`, `1`. @default 0.5 */
  cpu?: number;
  /** Memory, which must be `2 × cpu` Gi on Consumption, e.g. `"1Gi"`. @default "1Gi" */
  memory?: string;
}

/** A private registry: pull with a managed identity or a username and password secret. */
export interface RegistryProps {
  server: string;
  identity?: string;
  username?: string;
  passwordSecretRef?: string;
}

export type SecretsProps = Record<string, Redacted.Redacted<string> | string>;

/** Tag holding a digest of the write-only secret values. */
export const SECRETS_TAG = "alchemy::secrets";

/** Secret values are write-only, so track a digest of them in a tag. */
export const secretsDigest = (instanceId: string, secrets: SecretsProps | undefined) =>
  secretDigest(instanceId, JSON.stringify(Object.entries(secrets ?? {}).map(([k, v]) => [k, reveal(v)]).sort()));

export const secretsBody = (secrets: SecretsProps | undefined): Secret[] =>
  Object.entries(secrets ?? {}).map(([name, value]) => ({ name, value: reveal(value) }));

export const containersBody = (containers: ContainerProps[]): Container[] =>
  containers.map((c, i) => ({
    name: c.name ?? (i === 0 ? "main" : `container-${i}`),
    image: c.image,
    command: c.command,
    args: c.args,
    env: Object.entries(c.env ?? {}).flatMap(([name, value]): EnvironmentVar[] =>
      value === undefined
        ? []
        : typeof value === "string"
          ? [{ name, value }]
          : [{ name, secretRef: value.secretRef }],
    ),
    resources: { cpu: c.cpu ?? 0.5, memory: c.memory ?? "1Gi" },
  }));

const lower = (s: string | undefined) => s?.toLowerCase();

export const identityView = (identity: ManagedServiceIdentity | undefined) => ({
  type: (identity?.type ?? "None").replace(/\s/g, "").toLowerCase(),
  user: Object.keys(identity?.userAssignedIdentities ?? {}).map((k) => k.toLowerCase()).sort(),
});

export const secretNamesView = (secrets: Secret[] | undefined) => (secrets ?? []).map((s) => s.name).sort();

export const registriesView = (registries: RegistryCredentials[] | undefined) =>
  (registries ?? [])
    .map((r) => [lower(r.server), lower(r.identity) ?? null, r.username ?? null, r.passwordSecretRef ?? null])
    .sort();

export const containersView = (containers: Container[] | undefined) =>
  (containers ?? []).map((c) => ({
    name: c.name,
    image: c.image,
    command: c.command ?? [],
    args: c.args ?? [],
    env: (c.env ?? []).map((e) => [e.name, e.value ?? null, e.secretRef ?? null]).sort(),
    cpu: c.resources?.cpu,
    memory: c.resources?.memory?.replace(/\.0+Gi$/, "Gi"),
  }));
