import type { Configuration as SdkConfiguration } from "@azure/arm-mysql-flexible";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, orUndefinedIfNotFound } from "../Arm.ts";
import type { Providers } from "../Providers.ts";
import { childDiff } from "../Sql/internal.ts";
import { mysqlClient } from "./Client.ts";
import { listNone } from "../internal/List.ts";

export interface ConfigurationProps {
  /** Resource group of the server. Changing it replaces the setting. */
  resourceGroup: string;
  /** Name of the server (`server.serverName`). Changing it replaces the setting. */
  server: string;
  /** Server parameter, e.g. `require_secure_transport`, `time_zone`. Changing it replaces the setting. */
  name: string;
  /** Value to set, e.g. `"OFF"`, `"+00:00"`. Compared case-insensitively. */
  value: string;
}

export interface ConfigurationAttributes {
  /** Server parameter. */
  name: string;
  /** ARM ID of the setting. */
  configurationId: string;
  /** Resource group of the server. */
  resourceGroup: string;
  /** Name of the server. */
  server: string;
  /** Current value. */
  value: string;
  /** Azure's default, restored when the setting is deleted. */
  defaultValue: string;
  /** Whether the value only applies after a server restart (a static parameter). */
  pendingRestart: boolean;
}

export interface Configuration extends Resource<
  "Azure.MySQL.Configuration",
  ConfigurationProps,
  ConfigurationAttributes,
  never,
  Providers
> {}

/**
 * A server parameter on a MySQL flexible server
 * (`Microsoft.DBforMySQL/flexibleServers/configurations`). Every parameter
 * already exists with Azure's default: this resource overrides the value,
 * and deleting it restores the default. Static parameters apply only after
 * a server restart, which Alchemy doesn't trigger (`pendingRestart` says so).
 *
 * ### Overriding a Server Parameter
 * **Example:** Allow non-TLS connections
 * ```typescript
 * yield* Azure.MySQL.Configuration("no-tls", {
 *   resourceGroup: mysql.resourceGroup,
 *   server: mysql.serverName,
 *   name: "require_secure_transport",
 *   value: "OFF",
 * });
 * ```
 *
 * @resource
 */
export const Configuration = Resource<Configuration>("Azure.MySQL.Configuration");

const getConfiguration = (resourceGroup: string, server: string, name: string) =>
  Effect.flatMap(mysqlClient, (client) =>
    orUndefinedIfNotFound(azure("configurations.get", () => client.configurations.get(resourceGroup, server, name))),
  );

const toAttrs = (
  resourceGroup: string,
  server: string,
  name: string,
  config: SdkConfiguration,
): ConfigurationAttributes => ({
  name,
  configurationId: config.id!,
  resourceGroup,
  server,
  value: config.value ?? "",
  defaultValue: config.defaultValue ?? "",
  pendingRestart: config.isConfigPendingRestart === "True",
});

const sameValue = (a: string | undefined, b: string | undefined) => (a ?? "").toLowerCase() === (b ?? "").toLowerCase();

export const ConfigurationProvider = () =>
  Provider.succeed(Configuration, {
    stables: ["name", "configurationId", "resourceGroup", "server"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return childDiff(news, olds, output, ["name", "resourceGroup", "server"]);
    }),

    // Every parameter always exists on the server: nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const server = output?.server ?? olds.server;
      const name = output?.name ?? olds.name;
      const observed = yield* getConfiguration(resourceGroup, server, name);
      return observed === undefined ? undefined : toAttrs(resourceGroup, server, name, observed);
    }),

    reconcile: Effect.fn(function* ({ news }) {
      const client = yield* mysqlClient;
      const { resourceGroup, server, name, value } = news;
      const observed = yield* getConfiguration(resourceGroup, server, name);
      if (observed !== undefined && sameValue(observed.value, value)) {
        return toAttrs(resourceGroup, server, name, observed);
      }
      const updated = yield* azure("configurations.update", () =>
        client.configurations.beginUpdateAndWait(resourceGroup, server, name, { value, source: "user-override" }),
      );
      return toAttrs(resourceGroup, server, name, updated);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* mysqlClient;
      const observed = yield* getConfiguration(output.resourceGroup, output.server, output.name);
      if (observed === undefined || observed.defaultValue === undefined) return;
      if (sameValue(observed.value, observed.defaultValue)) return;
      yield* ignoreNotFound(
        azure("configurations.update", () =>
          client.configurations.beginUpdateAndWait(output.resourceGroup, output.server, output.name, {
            value: observed.defaultValue,
            source: "system-default",
          }),
        ),
      );
    }),
  });
