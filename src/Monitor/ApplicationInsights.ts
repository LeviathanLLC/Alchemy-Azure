import type { GenericResource } from "@azure/arm-resources";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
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
import { resourcesClient } from "../Clients.ts";
import { azureEnvironment } from "../Environment.ts";
import { armDiff } from "../internal/Diff.ts";
import { listOwned } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";

export interface ApplicationInsightsProps {
  /** Resource group to create the component in. Changing it replaces it. */
  resourceGroup: string;
  /** Name of the component. Generated when omitted. Changing it replaces it. */
  name?: string;
  /**
   * Location of the component. Changing it replaces it.
   * @default the resource group's location
   */
  location?: string;
  /** ARM ID of the Log Analytics workspace that stores the telemetry. */
  workspaceId: string;
  /** Application type. @default "web" */
  applicationType?: "web" | "other";
  /** Require Entra ID auth for ingestion (instead of the connection string's key alone). @default false */
  disableLocalAuth?: boolean;
  /** Percentage of telemetry to keep (sampling at ingestion), 0-100. @default 100 */
  samplingPercentage?: number;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface ApplicationInsightsAttributes {
  /** Name of the component. */
  name: string;
  /** ARM ID of the component. */
  componentId: string;
  /** Resource group of the component. */
  resourceGroup: string;
  /** Location of the component. */
  location: string;
  /** Connection string: set it as `APPLICATIONINSIGHTS_CONNECTION_STRING` in an app. */
  connectionString: Redacted.Redacted<string>;
  /** Application ID, for the query API. */
  appId: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface ApplicationInsights extends Resource<
  "Azure.Monitor.ApplicationInsights",
  ApplicationInsightsProps,
  ApplicationInsightsAttributes,
  never,
  Providers
> {}

/**
 * An Application Insights component (`Microsoft.Insights/components`),
 * workspace-based: request, dependency and exception telemetry from apps,
 * stored in a Log Analytics workspace.
 *
 * ### Instrumenting a Web App
 * **Example:** Telemetry for an App Service app
 * ```typescript
 * const logs = yield* Azure.Monitor.LogAnalyticsWorkspace("logs", { resourceGroup });
 * const insights = yield* Azure.Monitor.ApplicationInsights("insights", {
 *   resourceGroup,
 *   workspaceId: logs.workspaceId,
 * });
 * const app = yield* Azure.Web.WebApp("api", {
 *   resourceGroup,
 *   serverFarmId: plan.appServicePlanId,
 *   appSettings: { APPLICATIONINSIGHTS_CONNECTION_STRING: insights.connectionString },
 * });
 * ```
 *
 * @resource
 */
export const ApplicationInsights = Resource<ApplicationInsights>("Azure.Monitor.ApplicationInsights");

/**
 * No maintained `@azure/arm-*` client covers components (`@azure/arm-appinsights`
 * is the legacy ms-rest generation), so they go through the generic ARM
 * resource API at the current GA version.
 */
const API_VERSION = "2020-02-02";

const componentName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 255 });

const componentId = (subscriptionId: string, resourceGroup: string, name: string) =>
  `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}/providers/Microsoft.Insights/components/${name}`;

/** The by-ID operations put their own `/` before the ID. */
const byId = (id: string) => id.replace(/^\/+/, "");

const getComponent = (resourceGroup: string, name: string) =>
  Effect.gen(function* () {
    const { subscriptionId } = yield* azureEnvironment;
    const client = yield* resourcesClient;
    return yield* orUndefinedIfNotFound(
      azure("components.get", () =>
        client.resources.getById(byId(componentId(subscriptionId, resourceGroup, name)), API_VERSION),
      ),
    );
  });

const props = (c: GenericResource) => (c.properties ?? {}) as Record<string, any>;

const toAttrs = (resourceGroup: string, name: string, c: GenericResource): ApplicationInsightsAttributes => ({
  name,
  componentId: c.id!,
  resourceGroup,
  location: c.location ?? "",
  connectionString: Redacted.make(String(props(c).ConnectionString ?? "")),
  appId: String(props(c).AppId ?? ""),
  tags: userTags(c.tags),
});

export const ApplicationInsightsProvider = () =>
  Provider.succeed(ApplicationInsights, {
    stables: ["name", "componentId", "resourceGroup", "location", "appId"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds);
    }),

    list: () =>
      listOwned("Microsoft.Insights/components", (r) =>
        getComponent(r.resourceGroup, r.name).pipe(Effect.map((c) => c && toAttrs(r.resourceGroup, r.name, c))),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* componentName(id, olds.name));
      const observed = yield* getComponent(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Insights");
      const { subscriptionId } = yield* azureEnvironment;
      const client = yield* resourcesClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* componentName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const desired = {
        Application_Type: news.applicationType ?? "web",
        WorkspaceResourceId: news.workspaceId,
        DisableLocalAuth: news.disableLocalAuth ?? false,
        SamplingPercentage: news.samplingPercentage ?? 100,
      };

      let observed = yield* getComponent(resourceGroup, name);
      const p = observed && props(observed);
      const inSync =
        p !== undefined &&
        p.Application_Type === desired.Application_Type &&
        String(p.WorkspaceResourceId ?? "").toLowerCase() === desired.WorkspaceResourceId.toLowerCase() &&
        (p.DisableLocalAuth ?? false) === desired.DisableLocalAuth &&
        (p.SamplingPercentage ?? 100) === desired.SamplingPercentage &&
        !tagsDiffer(observed!.tags, tags);
      if (!inSync) {
        const location = yield* resolveLocation(resourceGroup, news.location, observed?.location ?? output?.location);
        observed = yield* azure("components.createOrUpdate", () =>
          client.resources.createOrUpdateById(byId(componentId(subscriptionId, resourceGroup, name)), API_VERSION, {
            location,
            kind: "web",
            tags,
            properties: { ...desired, IngestionMode: "LogAnalytics" },
          }),
        );
      }
      return toAttrs(resourceGroup, name, observed!);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* resourcesClient;
      yield* ignoreNotFound(azure("components.delete", () => client.resources.deleteById(byId(output.componentId), API_VERSION)));
    }),
  });
