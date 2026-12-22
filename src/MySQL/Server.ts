import type { Server as SdkServer, ServerForUpdate } from "@azure/arm-mysql-flexible";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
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
import { armDiff } from "../internal/Diff.ts";
import { reveal } from "../internal/Redaction.ts";
import type { Providers } from "../Providers.ts";
import { PASSWORD_TAG, passwordDigest } from "../Sql/internal.ts";
import { mysqlClient } from "./Client.ts";
import { listOwned } from "../internal/List.ts";

export interface MySqlHighAvailability {
  /** `ZoneRedundant` or `SameZone`; not available on Burstable. @default "Disabled" */
  mode: "Disabled" | "ZoneRedundant" | "SameZone";
  /** Availability zone of the standby server. */
  standbyAvailabilityZone?: string;
}

export interface ServerProps {
  /** Resource group to create the server in. Changing it replaces the server. */
  resourceGroup: string;
  /**
   * Globally unique server name (`<name>.mysql.database.azure.com`):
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
   * MySQL version, e.g. `"8.4"` (LTS) or `"8.0.21"`. Changing it replaces the
   * server (Azure's in-place major upgrade isn't driven from here).
   * @default "8.4"
   */
  version?: "8.4" | "8.0.21" | (string & {});
  /**
   * Compute SKU name, e.g. `Standard_B1ms`, `Standard_D2ds_v4`. Changes resize in place.
   * @default "Standard_B1ms" — 1 burstable vCore, 2 GiB, the cheapest tier
   */
  sku?: string;
  /** Compute tier matching `sku`. @default "Burstable" */
  tier?: "Burstable" | "GeneralPurpose" | "MemoryOptimized";
  /** Storage size in GiB (20-16384). Azure can only grow it. @default 20 */
  storageSizeGB?: number;
  /** Provisioned IOPS. Omitted: left as Azure sets it. */
  iops?: number;
  /** Grow storage automatically when it runs low. Omitted: left as Azure sets it (enabled). */
  autoGrow?: "Enabled" | "Disabled";
  /** Days of point-in-time-restore backups (1-35). @default 7 */
  backupRetentionDays?: number;
  /** Keep backups geo-redundant. Changing it replaces the server. @default "Disabled" */
  geoRedundantBackup?: "Enabled" | "Disabled";
  /** High availability. Omitted: left as Azure sets it (disabled). */
  highAvailability?: MySqlHighAvailability;
  /** Availability zone of the server. Only used when creating it. */
  availabilityZone?: string;
  /**
   * ARM ID of a subnet delegated to `Microsoft.DBforMySQL/flexibleServers`,
   * for private access (no public endpoint). Changing it replaces the server.
   */
  delegatedSubnetId?: string;
  /** ARM ID of the private DNS zone for private access. Changing it replaces the server. */
  privateDnsZoneId?: string;
  /** Admin login. Azure can't rename it: changing it replaces the server. */
  administratorLogin: string;
  /** Admin password. Changing it updates the server in place. */
  administratorLoginPassword: Redacted.Redacted<string> | string;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface ServerAttributes {
  /** Name of the server. */
  name: string;
  /** Name of the server (alias of `name`), for databases, firewall rules and configurations. */
  serverName: string;
  /** ARM ID of the server: use it as a role-assignment scope. */
  serverId: string;
  /** Host to connect to, `<name>.mysql.database.azure.com`. */
  fullyQualifiedDomainName: string;
  /** Resource group of the server. */
  resourceGroup: string;
  /** Location of the server. */
  location: string;
  /** MySQL version. */
  version: string;
  /** Admin login. */
  administratorLogin: string;
  /** `Enabled` for public access (firewall rules apply), `Disabled` with a delegated subnet. */
  publicNetworkAccess: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface Server extends Resource<
  "Azure.MySQL.Server",
  ServerProps,
  ServerAttributes,
  never,
  Providers
> {}

/**
 * An Azure Database for MySQL flexible server
 * (`Microsoft.DBforMySQL/flexibleServers`). Defaults to MySQL 8.4 (LTS) on a
 * Burstable `Standard_B1ms` with 20 GiB of storage and public access
 * (connections still need a `FirewallRule`).
 *
 * The password is write-only in Azure: Alchemy tracks a keyed digest of it
 * in a tag to apply rotations. For private access give `delegatedSubnetId`
 * (a subnet delegated to `Microsoft.DBforMySQL/flexibleServers`) and
 * `privateDnsZoneId` (a zone named `<anything>.mysql.database.azure.com`).
 *
 * ### Creating a Server
 * **Example:** Burstable server with a database
 * ```typescript
 * const mysql = yield* Azure.MySQL.Server("mysql", {
 *   resourceGroup: group.resourceGroupName,
 *   administratorLogin: "mysqladmin",
 *   administratorLoginPassword: Redacted.make(process.env.MYSQL_PASSWORD!),
 * });
 * const db = yield* Azure.MySQL.Database("app", {
 *   resourceGroup: mysql.resourceGroup,
 *   server: mysql.serverName,
 * });
 * ```
 *
 * @resource
 */
export const Server = Resource<Server>("Azure.MySQL.Server");

/**
 * Azure accepts 63 characters, but creating a server with a near-limit name
 * failed with an opaque `InternalServerError` minutes in, while the same
 * request with a short name succeeded: generated names stay at 40.
 */
const serverName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: name === undefined ? 40 : 63, lowercase: true });

const getServer = (resourceGroup: string, name: string) =>
  Effect.flatMap(mysqlClient, (client) =>
    orUndefinedIfNotFound(azure("mysqlServers.get", () => client.servers.get(resourceGroup, name))),
  );

const toAttrs = (resourceGroup: string, name: string, server: SdkServer): ServerAttributes => ({
  name,
  serverName: name,
  serverId: server.id!,
  fullyQualifiedDomainName: server.fullyQualifiedDomainName ?? `${name}.mysql.database.azure.com`,
  resourceGroup,
  location: server.location,
  version: server.version ?? "",
  administratorLogin: server.administratorLogin ?? "",
  publicNetworkAccess: server.network?.publicNetworkAccess ?? "Enabled",
  tags: userTags(server.tags),
});

export const ServerProvider = () =>
  Provider.succeed(Server, {
    stables: ["name", "serverName", "serverId", "fullyQualifiedDomainName", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, [
        "administratorLogin",
        "version",
        "geoRedundantBackup",
        "delegatedSubnetId",
        "privateDnsZoneId",
      ]);
    }),

    list: () =>
      listOwned("Microsoft.DBforMySQL/flexibleServers", (r) =>
        getServer(r.resourceGroup, r.name).pipe(Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o))),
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
      yield* ensureRegistered("Microsoft.DBforMySQL");
      const client = yield* mysqlClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* serverName(id, undefined));
      const digest = passwordDigest(instanceId, news.administratorLogin, news.administratorLoginPassword);
      const tags = { ...(yield* desiredTags(id, news.tags)), ...(digest ? { [PASSWORD_TAG]: digest } : {}) };
      const sku = { name: news.sku ?? "Standard_B1ms", tier: news.tier ?? "Burstable" };
      const storageSizeGB = news.storageSizeGB ?? 20;
      const backupRetentionDays = news.backupRetentionDays ?? 7;

      let observed = yield* getServer(resourceGroup, name);

      if (observed === undefined) {
        const location = yield* resolveLocation(resourceGroup, news.location, output?.location);
        observed = yield* azure("mysqlServers.create", () =>
          client.servers.beginCreateAndWait(resourceGroup, name, {
            location,
            tags,
            sku,
            version: news.version ?? "8.4",
            createMode: "Default",
            administratorLogin: news.administratorLogin,
            administratorLoginPassword: reveal(news.administratorLoginPassword),
            storage: {
              storageSizeGB,
              ...(news.iops !== undefined ? { iops: news.iops } : {}),
              ...(news.autoGrow !== undefined ? { autoGrow: news.autoGrow } : {}),
            },
            backup: { backupRetentionDays, geoRedundantBackup: news.geoRedundantBackup ?? "Disabled" },
            ...(news.highAvailability ? { highAvailability: news.highAvailability } : {}),
            ...(news.availabilityZone ? { availabilityZone: news.availabilityZone } : {}),
            ...(news.delegatedSubnetId
              ? {
                  network: {
                    delegatedSubnetResourceId: news.delegatedSubnetId,
                    ...(news.privateDnsZoneId ? { privateDnsZoneResourceId: news.privateDnsZoneId } : {}),
                  },
                }
              : {}),
          }),
        );
      } else {
        // PATCH only what differs from observed state.
        const patch: ServerForUpdate = {};
        if (observed.sku?.name !== sku.name || observed.sku?.tier !== sku.tier) patch.sku = sku;
        const storage = observed.storage ?? {};
        if (
          (storage.storageSizeGB ?? 0) < storageSizeGB ||
          (news.iops !== undefined && storage.iops !== news.iops) ||
          (news.autoGrow !== undefined && storage.autoGrow !== news.autoGrow)
        ) {
          patch.storage = {
            storageSizeGB: Math.max(storage.storageSizeGB ?? 0, storageSizeGB),
            ...(news.iops !== undefined ? { iops: news.iops } : {}),
            ...(news.autoGrow !== undefined ? { autoGrow: news.autoGrow } : {}),
          };
        }
        if (observed.backup?.backupRetentionDays !== backupRetentionDays) {
          patch.backup = { backupRetentionDays };
        }
        const ha = news.highAvailability;
        if (
          ha !== undefined &&
          ((observed.highAvailability?.mode ?? "Disabled") !== ha.mode ||
            (ha.standbyAvailabilityZone !== undefined &&
              observed.highAvailability?.standbyAvailabilityZone !== ha.standbyAvailabilityZone))
        ) {
          patch.highAvailability = ha;
        }
        if (tagsDiffer(observed.tags, tags)) {
          patch.tags = tags;
          if (digest !== undefined && observed.tags?.[PASSWORD_TAG] !== digest) {
            patch.administratorLoginPassword = reveal(news.administratorLoginPassword);
          }
        }
        if (Object.keys(patch).length > 0) {
          observed = yield* azure("mysqlServers.update", () =>
            client.servers.beginUpdateAndWait(resourceGroup, name, patch),
          );
        }
      }
      return toAttrs(resourceGroup, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* mysqlClient;
      yield* ignoreNotFound(
        azure("mysqlServers.delete", () => client.servers.beginDeleteAndWait(output.resourceGroup, output.name)),
      );
    }),
  });
