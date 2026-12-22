import type { Server as SdkServer, ServerUpdate } from "@azure/arm-sql";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import {
  azure,
  desiredTags,
  ensureRegistered,
  ignoreNotFound,
  isOwned,
  orUndefinedIfNotFound,
  physicalName,
  resolveLocation,
  tagsDiffer,
  userTags,
} from "../Arm.ts";
import { deployerTenantId } from "../Environment.ts";
import { armDiff } from "../internal/Diff.ts";
import { reveal } from "../internal/Redaction.ts";
import type { Providers } from "../Providers.ts";
import { sqlClient } from "./Client.ts";
import { PASSWORD_TAG, passwordDigest } from "./internal.ts";
import { listOwned } from "../internal/List.ts";

export interface SqlEntraAdmin {
  /** Display name of the admin user, group or app, e.g. `dba-team`. */
  login: string;
  /** Object ID of the admin (a user, a group, or a managed identity's `principalId`). */
  objectId: string;
  /**
   * Tenant of the admin.
   * @default the deploying identity's tenant
   */
  tenantId?: string;
  /** @default "Group" */
  principalType?: "User" | "Group" | "Application";
}

export interface ServerProps {
  /** Resource group to create the server in. Changing it replaces the server. */
  resourceGroup: string;
  /**
   * Globally unique server name (`<name>.database.windows.net`): 1-63
   * lowercase letters, digits and `-`. Generated when omitted. Changing it
   * replaces the server and every database on it.
   */
  name?: string;
  /**
   * Location of the server. Changing it replaces the server.
   * @default the resource group's location
   */
  location?: string;
  /**
   * SQL authentication admin login. Azure can't rename it: changing it
   * replaces the server. Omit it (with `entraAdmin`) for Entra-only auth.
   */
  administratorLogin?: string;
  /** Password for `administratorLogin`. Changing it updates the server in place. */
  administratorLoginPassword?: Redacted.Redacted<string> | string;
  /** Microsoft Entra admin of the server. */
  entraAdmin?: SqlEntraAdmin;
  /**
   * Allow only Microsoft Entra authentication (needs `entraAdmin`).
   * @default true when `entraAdmin` is set and `administratorLogin` is not
   */
  entraOnlyAuthentication?: boolean;
  /** Minimum TLS version. @default "1.2" */
  minimalTlsVersion?: "1.2" | "1.3";
  /** Allow access over public endpoints (subject to firewall rules). @default "Enabled" */
  publicNetworkAccess?: "Enabled" | "Disabled";
  /** User tags. */
  tags?: Record<string, string>;
}

export interface ServerAttributes {
  /** Name of the server. */
  name: string;
  /** Name of the server (alias of `name`), for databases and firewall rules. */
  serverName: string;
  /** ARM ID of the server: use it as a role-assignment scope. */
  serverId: string;
  /** Host to connect to, `<name>.database.windows.net`. */
  fullyQualifiedDomainName: string;
  /** Resource group of the server. */
  resourceGroup: string;
  /** Location of the server. */
  location: string;
  /** SQL authentication admin login, if any. */
  administratorLogin: string | undefined;
  /** User tags. */
  tags: Record<string, string>;
}

export interface Server extends Resource<
  "Azure.Sql.Server",
  ServerProps,
  ServerAttributes,
  never,
  Providers
> {}

/** Neither a SQL admin login nor an Entra admin was given. */
export class SqlServerAdminRequired extends Data.TaggedError("Azure.Sql.ServerAdminRequired")<{
  readonly message: string;
}> {}

/**
 * An Azure SQL logical server (`Microsoft.Sql/servers`): the endpoint and
 * admin boundary for Azure SQL databases.
 *
 * Give it a SQL admin (`administratorLogin` + `administratorLoginPassword`),
 * a Microsoft Entra admin (`entraAdmin`), or both. With only an Entra admin
 * the server allows Entra authentication only. The password is write-only in
 * Azure: Alchemy tracks a digest of it in a tag to apply rotations.
 *
 * ### Creating a Server
 * **Example:** Entra-only server administered by a group
 * ```typescript
 * const sql = yield* Azure.Sql.Server("sql", {
 *   resourceGroup: group.resourceGroupName,
 *   entraAdmin: { login: "dba-team", objectId: "00000000-0000-0000-0000-000000000000" },
 * });
 * ```
 *
 * **Example:** SQL authentication admin
 * ```typescript
 * const sql = yield* Azure.Sql.Server("sql", {
 *   resourceGroup: group.resourceGroupName,
 *   administratorLogin: "sqladmin",
 *   administratorLoginPassword: Redacted.make(process.env.SQL_PASSWORD!),
 * });
 * ```
 *
 * @resource
 */
export const Server = Resource<Server>("Azure.Sql.Server");

const serverName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 63, lowercase: true });

/** GET the server with its Entra admin expanded. */
const getServer = (resourceGroup: string, name: string) =>
  Effect.flatMap(sqlClient, (client) =>
    orUndefinedIfNotFound(
      azure("servers.get", () =>
        client.servers.get(resourceGroup, name, { expand: "administrators/activedirectory" }),
      ),
    ),
  );

const toAttrs = (resourceGroup: string, name: string, server: SdkServer): ServerAttributes => ({
  name,
  serverName: name,
  serverId: server.id!,
  fullyQualifiedDomainName: server.fullyQualifiedDomainName ?? `${name}.database.windows.net`,
  resourceGroup,
  location: server.location,
  administratorLogin: server.administratorLogin ?? undefined,
  tags: userTags(server.tags),
});

export const ServerProvider = () =>
  Provider.succeed(Server, {
    stables: ["name", "serverName", "serverId", "fullyQualifiedDomainName", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, ["administratorLogin"]);
    }),

    list: () =>
      listOwned(
        "Microsoft.Sql/servers",
        (r) =>
          getServer(r.resourceGroup, r.name).pipe(
            Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o)),
          )
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* serverName(id, olds.name));
      const observed = yield* getServer(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, instanceId, news, output }) {
      if (news.administratorLogin === undefined && news.entraAdmin === undefined) {
        return yield* new SqlServerAdminRequired({
          message: "Azure.Sql.Server needs administratorLogin (+ administratorLoginPassword), entraAdmin, or both",
        });
      }
      yield* ensureRegistered("Microsoft.Sql");
      const client = yield* sqlClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* serverName(id, undefined));
      const digest = passwordDigest(instanceId, news.administratorLogin, news.administratorLoginPassword);
      const tags = {
        ...(yield* desiredTags(id, news.tags)),
        ...(digest ? { [PASSWORD_TAG]: digest } : {}),
      };
      const minimalTlsVersion = news.minimalTlsVersion ?? "1.2";
      const publicNetworkAccess = news.publicNetworkAccess ?? "Enabled";
      const entra = news.entraAdmin
        ? {
            administratorType: "ActiveDirectory",
            login: news.entraAdmin.login,
            sid: news.entraAdmin.objectId,
            tenantId: news.entraAdmin.tenantId ?? (yield* deployerTenantId),
            principalType: news.entraAdmin.principalType ?? "Group",
            azureADOnlyAuthentication: news.entraOnlyAuthentication ?? news.administratorLogin === undefined,
          }
        : undefined;

      // Observe.
      let observed = yield* getServer(resourceGroup, name);

      // Ensure. Creation sets the admins in one PUT.
      if (observed === undefined) {
        const location = yield* resolveLocation(resourceGroup, news.location, output?.location);
        yield* azure("servers.createOrUpdate", () =>
          client.servers.createOrUpdate(resourceGroup, name, {
            location,
            tags,
            version: "12.0",
            administratorLogin: news.administratorLogin,
            administratorLoginPassword:
              news.administratorLoginPassword === undefined ? undefined : reveal(news.administratorLoginPassword),
            administrators: entra,
            minimalTlsVersion,
            publicNetworkAccess,
          }),
        );
        return toAttrs(resourceGroup, name, (yield* getServer(resourceGroup, name))!);
      }

      // Sync server settings: PATCH only what differs from observed state.
      const patch: ServerUpdate = {};
      if (observed.minimalTlsVersion !== minimalTlsVersion) patch.minimalTlsVersion = minimalTlsVersion;
      if ((observed.publicNetworkAccess ?? "Enabled") !== publicNetworkAccess)
        patch.publicNetworkAccess = publicNetworkAccess;
      if (tagsDiffer(observed.tags, tags)) {
        patch.tags = tags;
        // A changed digest means a new password (the tag is how we can tell).
        if (digest !== undefined && observed.tags?.[PASSWORD_TAG] !== digest) {
          patch.administratorLoginPassword = reveal(news.administratorLoginPassword!);
        }
      }
      if (Object.keys(patch).length > 0) {
        yield* azure("servers.update", () => client.servers.update(resourceGroup, name, patch));
      }

      // Sync the Entra admin and Entra-only flag against what the server reports.
      const current = observed.administrators;
      if (
        entra !== undefined &&
        (current?.sid?.toLowerCase() !== entra.sid.toLowerCase() ||
          current?.login !== entra.login ||
          current?.tenantId?.toLowerCase() !== entra.tenantId.toLowerCase())
      ) {
        yield* azure("serverAzureADAdministrators.createOrUpdate", () =>
          client.serverAzureADAdministrators.createOrUpdate(resourceGroup, name, "ActiveDirectory", {
            administratorType: "ActiveDirectory",
            login: entra.login,
            sid: entra.sid,
            tenantId: entra.tenantId,
          }),
        );
      }
      if (entra === undefined && current?.sid !== undefined) {
        yield* ignoreNotFound(
          azure("serverAzureADAdministrators.delete", () =>
            client.serverAzureADAdministrators.delete(resourceGroup, name, "ActiveDirectory"),
          ),
        );
      }
      const entraOnly = entra?.azureADOnlyAuthentication ?? false;
      if ((current?.azureADOnlyAuthentication ?? false) !== entraOnly) {
        yield* azure("serverAzureADOnlyAuthentications.createOrUpdate", () =>
          client.serverAzureADOnlyAuthentications.createOrUpdate(resourceGroup, name, "Default", {
            azureADOnlyAuthentication: entraOnly,
          }),
        );
      }

      observed = (yield* getServer(resourceGroup, name)) ?? observed;
      return toAttrs(resourceGroup, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* sqlClient;
      yield* ignoreNotFound(azure("servers.delete", () => client.servers.delete(output.resourceGroup, output.name)));
    }),
  });
