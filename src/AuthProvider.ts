import { getEnvRequired } from "alchemy/Auth/Env";
import {
  makeStoredAuthProvider,
  storedSecret,
  type StoredAuthConfig,
} from "alchemy/Auth/StoredAuthProvider";
import { reveal } from "./internal/Redaction.ts";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";

export const AZURE_AUTH_PROVIDER_NAME = "Azure";
export const AZURE_SUBSCRIPTION_ID_ENV = "AZURE_SUBSCRIPTION_ID";
export const AZURE_TENANT_ID_ENV = "AZURE_TENANT_ID";
export const AZURE_CLIENT_ID_ENV = "AZURE_CLIENT_ID";
export const AZURE_CLIENT_SECRET_ENV = "AZURE_CLIENT_SECRET";
export const AZURE_LOCATION_ENV = "AZURE_LOCATION";

/** Location used when neither the profile, `AZURE_LOCATION`, nor an `Azure.location` layer names one. */
export const DEFAULT_AZURE_LOCATION = "eastus";

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const validateGuid = (value: string) => (GUID.test(value.trim()) ? undefined : "Must be a GUID");
const validateOptionalGuid = (value: string) =>
  value.trim() === "" ? undefined : validateGuid(value);

export type AzureAuthConfig = StoredAuthConfig;

/**
 * What the `Azure` auth provider resolves to.
 *
 * With `clientId` + `clientSecret` + `tenantId` the provider authenticates as
 * that service principal (`ClientSecretCredential`). Without them it uses
 * `DefaultAzureCredential` from `@azure/identity`, which tries, in order,
 * environment credentials, workload identity, managed identity, the Azure CLI
 * (`az login`), Azure PowerShell and the Azure Developer CLI.
 */
export type AzureResolvedCredentials = {
  subscriptionId: string;
  tenantId: string | undefined;
  clientId: string | undefined;
  clientSecret: Redacted.Redacted<string> | undefined;
  /** Default location for resources created without an explicit one. */
  location: string;
  source: { type: "stored" | "env"; details?: string };
};

const optionalEnv = (name: string) =>
  Config.option(Config.String(name)).pipe(
    Effect.map((value) => Option.getOrUndefined(Option.filter(value, (v) => v !== ""))),
    Effect.orElseSucceed(() => undefined),
  );

const azureAuth = makeStoredAuthProvider<AzureResolvedCredentials>({
  provider: AZURE_AUTH_PROVIDER_NAME,
  fields: [
    {
      name: "subscriptionId",
      label: "Azure subscription ID",
      validate: validateGuid,
    },
    {
      name: "tenantId",
      label: "Microsoft Entra tenant ID (leave empty to use az login / DefaultAzureCredential)",
      optional: true,
      validate: validateOptionalGuid,
    },
    {
      name: "clientId",
      label: "Service principal client ID (optional)",
      optional: true,
      validate: validateOptionalGuid,
    },
    {
      name: "clientSecret",
      label: "Service principal client secret (optional)",
      optional: true,
      secret: true,
    },
    {
      name: "location",
      label: "Default Azure location",
      optional: true,
      placeholder: DEFAULT_AZURE_LOCATION,
    },
  ],
  toResolved: (values) => ({
    subscriptionId: reveal(values.subscriptionId) ?? "",
    tenantId: reveal(values.tenantId) || undefined,
    clientId: reveal(values.clientId) || undefined,
    clientSecret: reveal(values.clientSecret) ? storedSecret(values.clientSecret) : undefined,
    location: reveal(values.location) || DEFAULT_AZURE_LOCATION,
    source: { type: "stored" },
  }),
  // `AZURE_SUBSCRIPTION_ID` alone is enough: the credential then comes from
  // `DefaultAzureCredential`, which itself reads `AZURE_CLIENT_ID`,
  // `AZURE_TENANT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_FEDERATED_TOKEN_FILE`, ...
  readEnvironment: Effect.gen(function* () {
    const subscriptionId = yield* getEnvRequired(AZURE_SUBSCRIPTION_ID_ENV);
    const location = yield* optionalEnv(AZURE_LOCATION_ENV);
    const tenantId = yield* optionalEnv(AZURE_TENANT_ID_ENV);
    return {
      subscriptionId,
      tenantId,
      // Leave the service principal to DefaultAzureCredential's
      // EnvironmentCredential, which also handles certificates and
      // federated tokens.
      clientId: undefined,
      clientSecret: undefined,
      location: location ?? DEFAULT_AZURE_LOCATION,
      source: {
        type: "env" as const,
        details: `${AZURE_SUBSCRIPTION_ID_ENV} + DefaultAzureCredential`,
      },
    };
  }),
  environment: [
    { name: AZURE_SUBSCRIPTION_ID_ENV, required: true },
    { name: AZURE_TENANT_ID_ENV, required: false },
    { name: AZURE_CLIENT_ID_ENV, required: false },
    { name: AZURE_CLIENT_SECRET_ENV, required: false, secret: true },
    { name: AZURE_LOCATION_ENV, required: false },
  ],
});

/**
 * Layer that registers the `Azure` auth provider with Alchemy, so
 * `alchemy login` / `alchemy configure` can store a subscription (and
 * optionally a service principal) in a profile.
 */
export const AzureAuth = azureAuth.layer;
