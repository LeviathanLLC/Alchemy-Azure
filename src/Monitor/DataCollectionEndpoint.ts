import type { DataCollectionEndpointResource } from "@azure/arm-monitor";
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
import { monitorClient } from "./Client.ts";

export interface DataCollectionEndpointProps {
  /** Resource group to create the endpoint in. Changing it replaces the endpoint. */
  resourceGroup: string;
  /** Name of the endpoint: 3-44 letters, digits and hyphens. Generated when omitted. Changing it replaces the endpoint. */
  name?: string;
  /**
   * Location of the endpoint: it must be the region of the resources that
   * send through it (an AKS cluster's for Prometheus). Changing it replaces the endpoint.
   * @default the resource group's location
   */
  location?: string;
  /** Kind of agents it serves. Changing it replaces the endpoint. @default Azure's default (any) */
  kind?: "Linux" | "Windows";
  /** Description. */
  description?: string;
  /** Whether agents reach it over the internet. @default "Enabled" */
  publicNetworkAccess?: "Enabled" | "Disabled" | "SecuredByPerimeter";
  /** User tags. */
  tags?: Record<string, string>;
}

export interface DataCollectionEndpointAttributes {
  /** Name of the endpoint. */
  name: string;
  /** ARM ID of the endpoint. */
  endpointId: string;
  /** Endpoint agents fetch their configuration from. */
  configurationAccessEndpoint: string;
  /** Endpoint for the Logs Ingestion API. */
  logsIngestionEndpoint: string;
  /** Endpoint for metrics ingestion. */
  metricsIngestionEndpoint: string;
  /** Resource group of the endpoint. */
  resourceGroup: string;
  /** Location of the endpoint. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface DataCollectionEndpoint extends Resource<
  "Azure.Monitor.DataCollectionEndpoint",
  DataCollectionEndpointProps,
  DataCollectionEndpointAttributes,
  never,
  Providers
> {}

/**
 * A data collection endpoint (`Microsoft.Insights/dataCollectionEndpoints`):
 * where Azure Monitor agents fetch their configuration and send data, such
 * as Managed Prometheus metrics from an AKS cluster (see
 * `Azure.Monitor.AzureMonitorWorkspace` for the full wiring), or logs sent
 * with the Logs Ingestion API.
 *
 * ### Creating an Endpoint
 * **Example:** Endpoint for Linux agents
 * ```typescript
 * const endpoint = yield* Azure.Monitor.DataCollectionEndpoint("dce", { resourceGroup, kind: "Linux" });
 * ```
 *
 * @resource
 */
export const DataCollectionEndpoint = Resource<DataCollectionEndpoint>("Azure.Monitor.DataCollectionEndpoint");

const endpointName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 44 });

const getEndpoint = (resourceGroup: string, name: string) =>
  Effect.flatMap(monitorClient, (client) =>
    orUndefinedIfNotFound(
      azure("dataCollectionEndpoints.get", () => client.dataCollectionEndpoints.get(resourceGroup, name)),
    ),
  );

const toAttrs = (resourceGroup: string, name: string, e: DataCollectionEndpointResource): DataCollectionEndpointAttributes => ({
  name,
  endpointId: e.id!,
  configurationAccessEndpoint: e.configurationAccess?.endpoint ?? "",
  logsIngestionEndpoint: e.logsIngestion?.endpoint ?? "",
  metricsIngestionEndpoint: e.metricsIngestion?.endpoint ?? "",
  resourceGroup,
  location: e.location ?? "",
  tags: userTags(e.tags),
});

export const DataCollectionEndpointProvider = () =>
  Provider.succeed(DataCollectionEndpoint, {
    stables: [
      "name",
      "endpointId",
      "configurationAccessEndpoint",
      "logsIngestionEndpoint",
      "metricsIngestionEndpoint",
      "resourceGroup",
      "location",
    ],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, ["kind"]);
    }),

    list: () =>
      listOwned("Microsoft.Insights/dataCollectionEndpoints", (r) =>
        getEndpoint(r.resourceGroup, r.name).pipe(Effect.map((e) => e && toAttrs(r.resourceGroup, r.name, e))),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* endpointName(id, olds.name));
      const observed = yield* getEndpoint(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Insights");
      const client = yield* monitorClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* endpointName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const publicNetworkAccess = news.publicNetworkAccess ?? "Enabled";
      const description = news.description ?? "";

      let observed = yield* getEndpoint(resourceGroup, name);
      const inSync =
        observed !== undefined &&
        (observed.networkAcls?.publicNetworkAccess ?? "Enabled") === publicNetworkAccess &&
        (observed.description ?? "") === description &&
        !tagsDiffer(observed.tags, tags);
      if (!inSync) {
        const location = yield* resolveLocation(resourceGroup, news.location, observed?.location ?? output?.location);
        observed = yield* azure("dataCollectionEndpoints.create", () =>
          client.dataCollectionEndpoints.create(resourceGroup, name, {
            body: {
              location,
              tags,
              ...(news.kind ? { kind: news.kind } : {}),
              ...(news.description !== undefined ? { description: news.description } : {}),
              networkAcls: { publicNetworkAccess },
            },
          }),
        );
      }
      return toAttrs(resourceGroup, name, observed!);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* monitorClient;
      yield* ignoreNotFound(
        azure("dataCollectionEndpoints.delete", () => client.dataCollectionEndpoints.delete(output.resourceGroup, output.name)),
      );
    }),
  });
