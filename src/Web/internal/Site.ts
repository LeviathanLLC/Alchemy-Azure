import type { SiteConfigResource, Site } from "@azure/arm-appservice";
import type * as Redacted from "effect/Redacted";
import { reveal } from "../../internal/Redaction.ts";

/**
 * Pieces shared by web apps and their deployment slots, which are the same
 * kind of resource (`Microsoft.Web/sites` and `Microsoft.Web/sites/slots`).
 */

export interface ManagedIdentityProps {
  /** Give the app a system-assigned identity. @default false */
  systemAssigned?: boolean;
  /** ARM IDs of user-assigned identities to attach (`identity.identityId`). */
  userAssigned?: string[];
}

/** Site settings a web app and a slot both carry. */
export interface SiteSettingsProps {
  /**
   * Linux runtime stack, e.g. `NODE|22-lts`, `PYTHON|3.12`, `DOTNETCORE|8.0`,
   * or a container image as `DOCKER|nginx:latest`.
   */
  linuxFxVersion?: string;
  /** Startup command, e.g. `node server.js`. */
  appCommandLine?: string;
  /**
   * App settings, exposed to the app as environment variables. Alchemy owns
   * the full set: settings not listed here are removed. Wrap secrets in
   * `Redacted.make`.
   */
  appSettings?: Record<string, string | Redacted.Redacted<string>>;
  /** Keep the app loaded when idle (not available on Free/Shared tiers). @default false */
  alwaysOn?: boolean;
  /** Path App Service probes to decide instance health, e.g. `/healthz`. */
  healthCheckPath?: string;
  /** Redirect HTTP to HTTPS. @default true */
  httpsOnly?: boolean;
  /** Managed identities of the app. */
  identity?: ManagedIdentityProps;
}

/** `ManagedServiceIdentity` for desired identity props. */
export const identityFor = (identity: ManagedIdentityProps | undefined) => {
  const system = identity?.systemAssigned === true;
  const user = identity?.userAssigned ?? [];
  const type =
    system && user.length > 0
      ? "SystemAssigned, UserAssigned"
      : system
        ? "SystemAssigned"
        : user.length > 0
          ? "UserAssigned"
          : "None";
  return {
    type,
    ...(user.length > 0 ? { userAssignedIdentities: Object.fromEntries(user.map((id) => [id, {}])) } : {}),
  } as const;
};

export const identityMatches = (observed: Site["identity"], desired: ReturnType<typeof identityFor>) => {
  const normalize = (t: string | undefined) => (t ?? "None").replace(/\s/g, "").toLowerCase();
  if (normalize(observed?.type) !== normalize(desired.type)) return false;
  const have = Object.keys(observed?.userAssignedIdentities ?? {}).map((k) => k.toLowerCase()).sort();
  const want = Object.keys(desired.userAssignedIdentities ?? {}).map((k) => k.toLowerCase()).sort();
  return JSON.stringify(have) === JSON.stringify(want);
};

/** The `siteConfig` Alchemy manages. */
export const siteConfigFor = (news: SiteSettingsProps) =>
  ({
    linuxFxVersion: news.linuxFxVersion,
    appCommandLine: news.appCommandLine,
    alwaysOn: news.alwaysOn ?? false,
    healthCheckPath: news.healthCheckPath,
    minTlsVersion: "1.2",
    ftpsState: "Disabled",
    http20Enabled: true,
  }) as const;

/** Whether an observed site and its configuration match the desired settings. */
export const siteInSync = (
  observed: Site | undefined,
  config: SiteConfigResource | undefined,
  desired: {
    serverFarmId: string;
    httpsOnly: boolean;
    identity: ReturnType<typeof identityFor>;
    siteConfig: ReturnType<typeof siteConfigFor>;
    tagsDiffer: (observed: Site["tags"]) => boolean;
  },
): observed is Site =>
  observed !== undefined &&
  config !== undefined &&
  observed.serverFarmId?.toLowerCase() === desired.serverFarmId.toLowerCase() &&
  (observed.httpsOnly ?? false) === desired.httpsOnly &&
  identityMatches(observed.identity, desired.identity) &&
  !desired.tagsDiffer(observed.tags) &&
  (config.linuxFxVersion ?? "") === (desired.siteConfig.linuxFxVersion ?? "") &&
  (config.appCommandLine ?? "") === (desired.siteConfig.appCommandLine ?? "") &&
  (config.alwaysOn ?? false) === desired.siteConfig.alwaysOn &&
  (config.healthCheckPath ?? undefined) === desired.siteConfig.healthCheckPath;

/** Desired app settings with secrets revealed. */
export const appSettingsFor = (news: SiteSettingsProps) =>
  Object.fromEntries(Object.entries(news.appSettings ?? {}).map(([key, value]) => [key, reveal(value)]));

/** Whether two app-setting dictionaries hold the same entries. */
export const sameSettings = (a: Record<string, string> | undefined, b: Record<string, string> | undefined) => {
  const sorted = (r: Record<string, string> | undefined) => JSON.stringify(Object.entries(r ?? {}).sort());
  return sorted(a) === sorted(b);
};

/** Whether two name lists hold the same names, ignoring order. */
export const sameNames = (a: ReadonlyArray<string> | undefined, b: ReadonlyArray<string> | undefined) =>
  JSON.stringify([...(a ?? [])].sort()) === JSON.stringify([...(b ?? [])].sort());
