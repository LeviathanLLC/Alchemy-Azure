import type { Server as SdkServer, ServerForPatch } from "@azure/arm-postgresql-flexible";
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
import { PASSWORD_TAG, passwordDigest } from "../Sql/internal.ts";
import { postgresClient } from "./Client.ts";
import { listOwned } from "../internal/List.ts";

export interface PostgresEntraAdmin {
  /** Display name of the admin user, group or app; it is the role name to log in as. */
  principalName: string;
  /** Object ID of the admin (a user, a group, or a managed identity's `principalId`). */
  objectId: string;
  /** @default "Group" */
  principalType?: "User" | "Group" | "ServicePrincipal";
}

export interface ServerProps {
  /** Resource group to create the server in. Changing it replaces the server. */
  resourceGroup: string;
  /**
   * Globally unique server name (`<name>.postgres.database.azure.com`):
   * 3-63 lowercase letters, digits and `-`. Generated when omitted.
   * Changing it replaces the server and every database on it.
   */
  name?: string;
  /**
   * Location of the server. Changing it replaces the server.
   * @default the resource group's location
   */
  location?: string;
  /**
   * PostgreSQL major version. Raising it runs an in-place major version
   * upgrade; Azure can't downgrade.
   * @default "17"
   */
  version?: string;
  /**
   * Compute SKU name, e.g. `Standard_B1ms`, `Standard_D2ds_v5`. Changes resize in place.
   * @default "Standard_B1ms" — 1 burstable vCore, 2 GiB, the cheapest tier
   */
  sku?: string;
  /** Compute tier matching `sku`. @default "Burstable" */
  tier?: "Burstable" | "GeneralPurpose" | "MemoryOptimized";
  /** Storage size in GiB. Azure can only grow it. @default 32 */
  storageSizeGB?: number;
  /** Days of point-in-time-restore backups (7-35). @default 7 */
  backupRetentionDays?: number;
  /**
   * Password authentication admin login. Azure can't rename it: changing
   * it replaces the server. Omit it (with `entraAdmin`) for Entra-only auth.
   */
  administratorLogin?: string;
  /** Password for `administratorLogin`. Changing it updates the server in place. */
  administratorLoginPassword?: Redacted.Redacted<string> | string;
  /**
   * Microsoft Entra admin. Setting it enables Entra authentication; the
   * admin is in the deploying identity's tenant.
   */
  entraAdmin?: PostgresEntraAdmin;
  /** Allow access over the public endpoint (subject to firewall rules). @default "Enabled" */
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
  /** Host to connect to, `<name>.postgres.database.azure.com`. */
  fullyQualifiedDomainName: string;
  /** Resource group of the server. */
  resourceGroup: string;
  /** Location of the server. */
  location: string;
  /** PostgreSQL major version. */
  version: string;
  /** Password authentication admin login, if any. */
  administratorLogin: string | undefined;
  /** Object ID of the Entra admin Alchemy manages, if any. */
  entraAdminObjectId: string | undefined;
  /** User tags. */
  tags: Record<string, string>;
}

export interface Server extends Resource<
  "Azure.PostgreSQL.Server",
  ServerProps,
  ServerAttributes,
  never,
  Providers
> {}

/** Neither a password admin nor an Entra admin was given. */
export class PostgresServerAdminRequired extends Data.TaggedError("Azure.PostgreSQL.ServerAdminRequired")<{
  readonly message: string;
}> {}

/**
 * An Azure Database for PostgreSQL flexible server
 * (`Microsoft.DBforPostgreSQL/flexibleServers`). Defaults to PostgreSQL 17
 * on a Burstable `Standard_B1ms` with 32 GiB of storage.
 *
 * Give it a password admin (`administratorLogin` +
 * `administratorLoginPassword`), a Microsoft Entra admin (`entraAdmin`), or
 * both; each enables that authentication method. The password is
 * write-only in Azure: Alchemy tracks a digest of it in a tag to apply
 * rotations.
 *
 * ### Creating a Server
 * **Example:** Entra-only server
 * ```typescript
 * const pg = yield* Azure.PostgreSQL.Server("pg", {
 *   resourceGroup: group.resourceGroupName,
 *   entraAdmin: { principalName: "dba-team", objectId: "00000000-0000-0000-0000-000000000000" },
 * });
 * ```
 *
 * **Example:** Password admin on General Purpose compute
 * ```typescript
 * const pg = yield* Azure.PostgreSQL.Server("pg", {
 *   resourceGroup: group.resourceGroupName,
 *   sku: "Standard_D2ds_v5",
 *   tier: "GeneralPurpose",
 *   administratorLogin: "pgadmin",
 *   administratorLoginPassword: Redacted.make(process.env.PG_PASSWORD!),
 * });
 * ```
 *
 * @resource
 */
export const Server = Resource<Server>("Azure.PostgreSQL.Server");

const serverName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 63, lowercase: true });

const getServer = (resourceGroup: string, name: string) =>
  Effect.flatMap(postgresClient, (client) =>
    orUndefinedIfNotFound(azure("flexibleServers.get", () => client.servers.get(resourceGroup, name))),
  );

const getEntraAdmin = (resourceGroup: string, name: string, objectId: string) =>
  Effect.flatMap(postgresClient, (client) =>
    orUndefinedIfNotFound(
      azure("administratorsMicrosoftEntra.get", () =>
        client.administratorsMicrosoftEntra.get(resourceGroup, name, objectId),
      ),
    ),
  );

const toAttrs = (
  resourceGroup: string,
  name: string,
  server: SdkServer,
  entraAdminObjectId: string | undefined,
): ServerAttributes => ({
  name,
  serverName: name,
  serverId: server.id!,
  fullyQualifiedDomainName: server.fullyQualifiedDomainName ?? `${name}.postgres.database.azure.com`,
  resourceGroup,
  location: server.location,
  version: server.version ?? "",
  administratorLogin: server.administratorLogin ?? undefined,
  entraAdminObjectId,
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
        "Microsoft.DBforPostgreSQL/flexibleServers",
        (r) =>
          getServer(r.resourceGroup, r.name).pipe(
            Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o, undefined)),
          )
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* serverName(id, olds.name));
      const observed = yield* getServer(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed, output?.entraAdminObjectId ?? olds.entraAdmin?.objectId);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, instanceId, news, output }) {
      if (news.administratorLogin === undefined && news.entraAdmin === undefined) {
        return yield* new PostgresServerAdminRequired({
          message:
            "Azure.PostgreSQL.Server needs administratorLogin (+ administratorLoginPassword), entraAdmin, or both",
        });
      }
      yield* ensureRegistered("Microsoft.DBforPostgreSQL");
      const client = yield* postgresClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* serverName(id, undefined));
      const digest = passwordDigest(instanceId, news.administratorLogin, news.administratorLoginPassword);
      const tags = {
        ...(yield* desiredTags(id, news.tags)),
        ...(digest ? { [PASSWORD_TAG]: digest } : {}),
      };
      const tenantId = yield* deployerTenantId;
      const version = news.version ?? "17";
      const sku = { name: news.sku ?? "Standard_B1ms", tier: news.tier ?? "Burstable" };
      const storageSizeGB = news.storageSizeGB ?? 32;
      const backupRetentionDays = news.backupRetentionDays ?? 7;
      const publicNetworkAccess = news.publicNetworkAccess ?? "Enabled";
      const authConfig = {
        activeDirectoryAuth: news.entraAdmin ? "Enabled" : "Disabled",
        passwordAuth: news.administratorLogin !== undefined ? "Enabled" : "Disabled",
        ...(news.entraAdmin ? { tenantId } : {}),
      };

      // Observe.
      let observed = yield* getServer(resourceGroup, name);

      // Ensure.
      if (observed === undefined) {
        const location = yield* resolveLocation(resourceGroup, news.location, output?.location);
        observed = yield* azure("flexibleServers.createOrUpdate", () =>
          client.servers.createOrUpdate(resourceGroup, name, {
            location,
            tags,
            version,
            sku,
            storage: { storageSizeGB },
            backup: { backupRetentionDays },
            network: { publicNetworkAccess },
            authConfig,
            createMode: "Create",
            administratorLogin: news.administratorLogin,
            administratorLoginPassword:
              news.administratorLoginPassword === undefined ? undefined : reveal(news.administratorLoginPassword),
          }),
        );
      } else {
        // Sync: PATCH only what differs from observed state.
        const patch: ServerForPatch = {};
        if (observed.version !== version) patch.version = version;
        if (observed.sku?.name !== sku.name || observed.sku?.tier !== sku.tier) patch.sku = sku;
        if ((observed.storage?.storageSizeGB ?? 0) < storageSizeGB) patch.storage = { storageSizeGB };
        if (observed.backup?.backupRetentionDays !== backupRetentionDays) patch.backup = { backupRetentionDays };
        if ((observed.network?.publicNetworkAccess ?? "Enabled") !== publicNetworkAccess)
          patch.network = { publicNetworkAccess };
        if (
          (observed.authConfig?.activeDirectoryAuth ?? "Disabled") !== authConfig.activeDirectoryAuth ||
          (observed.authConfig?.passwordAuth ?? "Enabled") !== authConfig.passwordAuth
        )
          patch.authConfig = authConfig;
        if (tagsDiffer(observed.tags, tags)) {
          patch.tags = tags;
          if (digest !== undefined && observed.tags?.[PASSWORD_TAG] !== digest) {
            patch.administratorLoginPassword = reveal(news.administratorLoginPassword!);
          }
        }
        if (Object.keys(patch).length > 0) {
          observed = yield* azure("flexibleServers.update", () => client.servers.update(resourceGroup, name, patch));
        }
      }

      // Sync the Entra admin.
      if (news.entraAdmin) {
        const admin = news.entraAdmin;
        const principalType = admin.principalType ?? "Group";
        const current = yield* getEntraAdmin(resourceGroup, name, admin.objectId);
        if (
          current === undefined ||
          current.principalName !== admin.principalName ||
          current.principalType !== principalType
        ) {
          yield* azure("administratorsMicrosoftEntra.createOrUpdate", () =>
            client.administratorsMicrosoftEntra.createOrUpdate(resourceGroup, name, admin.objectId, {
              principalName: admin.principalName,
              principalType,
              tenantId,
            }),
          );
        }
      }
      // An admin dropped from props: remove the previously managed one.
      const previous = output?.entraAdminObjectId;
      if (previous !== undefined && previous !== news.entraAdmin?.objectId) {
        yield* ignoreNotFound(
          azure("administratorsMicrosoftEntra.delete", () =>
            client.administratorsMicrosoftEntra.delete(resourceGroup, name, previous),
          ),
        );
      }

      return toAttrs(resourceGroup, name, observed, news.entraAdmin?.objectId);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* postgresClient;
      yield* ignoreNotFound(
        azure("flexibleServers.delete", () => client.servers.delete(output.resourceGroup, output.name)),
      );
    }),
  });
