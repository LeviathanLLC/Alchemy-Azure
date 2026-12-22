import type { ManagedGrafana } from "@azure/arm-dashboard";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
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
import { listOwned } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { dashboardClient } from "./Client.ts";

export interface GrafanaProps {
  /** Resource group to create the instance in. Changing it replaces the instance. */
  resourceGroup: string;
  /**
   * Name of the instance: 2-23 letters, digits and hyphens, part of its URL.
   * Generated when omitted. Changing it replaces the instance.
   */
  name?: string;
  /**
   * Location of the instance. Changing it replaces the instance.
   * @default the resource group's location
   */
  location?: string;
  /** Pricing tier. Azure accepts only `Standard` for new instances. @default "Standard" */
  sku?: "Standard";
  /** Grafana major version, e.g. `"11"`. Can only go up. @default Azure's default at creation, then left alone */
  grafanaMajorVersion?: string;
  /** ARM IDs of Azure Monitor workspaces to add as Prometheus data sources. @default [] */
  azureMonitorWorkspaceIds?: string[];
  /** Allow Grafana API keys and service account tokens. @default false */
  apiKeys?: boolean;
  /** Fixed outbound IPs, to allow-list Grafana at data sources. @default false */
  deterministicOutboundIP?: boolean;
  /** @default "Enabled" */
  publicNetworkAccess?: "Enabled" | "Disabled";
  /** Spread across availability zones. Changing it replaces the instance. @default false */
  zoneRedundancy?: boolean;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface GrafanaAttributes {
  /** Name of the instance. */
  name: string;
  /** ARM ID of the instance: the scope for `Grafana Admin` / `Grafana Viewer` role assignments. */
  grafanaId: string;
  /** URL of the Grafana UI. */
  endpoint: string;
  /** Object ID of the instance's system-assigned identity: grant it `Monitoring Data Reader` / `Monitoring Reader` on its data sources. */
  principalId: string;
  /** Running Grafana version. */
  grafanaVersion: string;
  /** Resource group of the instance. */
  resourceGroup: string;
  /** Location of the instance. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface Grafana extends Resource<"Azure.Monitor.Grafana", GrafanaProps, GrafanaAttributes, never, Providers> {}

/**
 * An Azure Managed Grafana instance (`Microsoft.Dashboard/grafana`) with a
 * system-assigned identity, optionally wired to Azure Monitor workspaces
 * (Managed Prometheus). Grant the identity `Monitoring Data Reader` on each
 * workspace, and people `Grafana Admin`/`Editor`/`Viewer` on the instance.
 * See `Azure.Monitor.AzureMonitorWorkspace` for the full AKS wiring.
 *
 * Grafana is billed hourly per instance.
 *
 * ### Dashboards for Managed Prometheus
 * **Example:** Grafana reading a Prometheus workspace, with an admin group
 * ```typescript
 * const grafana = yield* Azure.Monitor.Grafana("grafana", {
 *   resourceGroup,
 *   azureMonitorWorkspaceIds: [prometheus.workspaceId],
 * });
 * yield* Azure.Authorization.RoleAssignment("grafana-reads-prometheus", {
 *   scope: prometheus.workspaceId,
 *   roleDefinitionId: "b0d8363b-8ddd-447d-831f-62ca05bff136", // Monitoring Data Reader
 *   principalId: grafana.principalId,
 *   principalType: "ServicePrincipal",
 * });
 * yield* Azure.Authorization.RoleAssignment("ops-grafana-admin", {
 *   scope: grafana.grafanaId,
 *   roleDefinitionId: "22926164-76b3-42b3-bc55-97df8dab3e41", // Grafana Admin
 *   principalId: opsGroupObjectId,
 *   principalType: "Group",
 * });
 * ```
 *
 * @resource
 */
export const Grafana = Resource<Grafana>("Azure.Monitor.Grafana");

const grafanaName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 23, suffixLength: 6 });

const getGrafana = (resourceGroup: string, name: string) =>
  Effect.flatMap(dashboardClient, (client) =>
    orUndefinedIfNotFound(azure("grafana.get", () => client.grafana.get(resourceGroup, name))),
  );

const enabled = (on: boolean | undefined) => (on ? "Enabled" : "Disabled");
const lowerIds = (ids: Iterable<string | undefined>) => [...ids].map((id) => (id ?? "").toLowerCase()).sort();

/** The settings this resource updates in place, normalized for comparison. */
const view = (g: ManagedGrafana, pinnedVersion: string | undefined) =>
  JSON.stringify({
    sku: g.sku?.name ?? "Standard",
    version: pinnedVersion === undefined ? null : (g.properties?.grafanaMajorVersion ?? null),
    workspaces: lowerIds(
      (g.properties?.grafanaIntegrations?.azureMonitorWorkspaceIntegrations ?? []).map((w) => w.azureMonitorWorkspaceResourceId),
    ),
    apiKey: g.properties?.apiKey ?? "Disabled",
    outboundIP: g.properties?.deterministicOutboundIP ?? "Disabled",
    publicNetworkAccess: g.properties?.publicNetworkAccess ?? "Enabled",
  });

const toAttrs = (resourceGroup: string, name: string, g: ManagedGrafana): GrafanaAttributes => ({
  name,
  grafanaId: (g as { id?: string }).id!,
  endpoint: g.properties?.endpoint ?? "",
  principalId: g.identity?.principalId ?? "",
  grafanaVersion: g.properties?.grafanaVersion ?? "",
  resourceGroup,
  location: g.location ?? "",
  tags: userTags(g.tags),
});

export const GrafanaProvider = () =>
  Provider.succeed(Grafana, {
    stables: ["name", "grafanaId", "endpoint", "principalId", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, ["zoneRedundancy"]);
    }),

    list: () =>
      listOwned("Microsoft.Dashboard/grafana", (r) =>
        getGrafana(r.resourceGroup, r.name).pipe(Effect.map((g) => g && toAttrs(r.resourceGroup, r.name, g))),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* grafanaName(id, olds.name));
      const observed = yield* getGrafana(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Dashboard");
      const client = yield* dashboardClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* grafanaName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const sku = { name: news.sku ?? "Standard" };
      const properties = {
        apiKey: enabled(news.apiKeys),
        deterministicOutboundIP: enabled(news.deterministicOutboundIP),
        publicNetworkAccess: news.publicNetworkAccess ?? "Enabled",
        grafanaIntegrations: {
          azureMonitorWorkspaceIntegrations: (news.azureMonitorWorkspaceIds ?? []).map((azureMonitorWorkspaceResourceId) => ({
            azureMonitorWorkspaceResourceId,
          })),
        },
        ...(news.grafanaMajorVersion !== undefined ? { grafanaMajorVersion: news.grafanaMajorVersion } : {}),
      };

      let observed = yield* getGrafana(resourceGroup, name);
      if (observed === undefined) {
        const location = yield* resolveLocation(resourceGroup, news.location, output?.location);
        observed = yield* azure("grafana.create", () =>
          client.grafana.create(resourceGroup, name, {
            location,
            tags,
            sku,
            identity: { type: "SystemAssigned" },
            properties: { ...properties, zoneRedundancy: enabled(news.zoneRedundancy) },
          }),
        );
      } else if (
        view(observed, news.grafanaMajorVersion) !== view({ sku, properties }, news.grafanaMajorVersion) ||
        tagsDiffer(observed.tags, tags)
      ) {
        // PATCH: leaves settings made in Grafana's own configuration (plugins, SMTP) alone.
        observed = yield* azure("grafana.update", () =>
          client.grafana.update(resourceGroup, name, { tags, sku, properties }),
        );
      }
      return toAttrs(resourceGroup, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* dashboardClient;
      yield* ignoreNotFound(azure("grafana.delete", () => client.grafana.delete(output.resourceGroup, output.name)));
    }),
  });
