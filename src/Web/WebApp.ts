import type { Site } from "@azure/arm-appservice";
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
import { webClient } from "../Clients.ts";
import { armDiff } from "../internal/Diff.ts";
import type { Providers } from "../Providers.ts";
import { listOwned } from "../internal/List.ts";
import {
  appSettingsFor,
  identityFor,
  sameNames,
  sameSettings,
  siteConfigFor,
  siteInSync,
  type SiteSettingsProps,
} from "./internal/Site.ts";

export { identityFor, type ManagedIdentityProps } from "./internal/Site.ts";

export interface WebAppProps extends SiteSettingsProps {
  /** Resource group to create the app in. Changing it replaces the app. */
  resourceGroup: string;
  /** ARM ID of the App Service plan that runs the app (`plan.appServicePlanId`). */
  serverFarmId: string;
  /**
   * Globally unique app name (2-60 letters, digits and `-`); the app is
   * served at `https://<name>.azurewebsites.net`. Generated when omitted.
   * Changing it replaces the app.
   */
  name?: string;
  /**
   * Location of the app; must match the plan's. Changing it replaces the app.
   * @default the resource group's location
   */
  location?: string;
  /**
   * Names of app settings that stay with their slot when deployment slots
   * are swapped ("deployment slot settings"). Left as Azure has them when
   * omitted.
   */
  slotSettingNames?: string[];
  /** User tags. */
  tags?: Record<string, string>;
}

export interface WebAppAttributes {
  /** Name of the app. */
  name: string;
  /** ARM ID of the app. */
  webAppId: string;
  /** Resource group of the app. */
  resourceGroup: string;
  /** Location of the app. */
  location: string;
  /** Default host name, `<name>.azurewebsites.net`. */
  defaultHostName: string;
  /** `https://<defaultHostName>`. */
  url: string;
  /** Object ID of the system-assigned identity, if enabled. */
  principalId: string | undefined;
  /** Comma-separated outbound IP addresses. */
  outboundIpAddresses: string | undefined;
  /** Value for the `asuid.<subdomain>` TXT record that proves domain ownership when binding a custom domain. */
  customDomainVerificationId: string | undefined;
  /** User tags. */
  tags: Record<string, string>;
}

export interface WebApp extends Resource<
  "Azure.Web.WebApp",
  WebAppProps,
  WebAppAttributes,
  never,
  Providers
> {}

/**
 * An App Service Web App (`Microsoft.Web/sites`) on Linux: a runtime stack or
 * a container image, app settings, and a managed identity. Deploy code
 * separately (zip deploy, GitHub Actions, or a container registry).
 *
 * ### Creating a Web App
 * **Example:** Node.js app with a setting and a system-assigned identity
 * ```typescript
 * const plan = yield* Azure.Web.AppServicePlan("plan", {
 *   resourceGroup: group.resourceGroupName,
 * });
 * const app = yield* Azure.Web.WebApp("site", {
 *   resourceGroup: group.resourceGroupName,
 *   serverFarmId: plan.appServicePlanId,
 *   linuxFxVersion: "NODE|22-lts",
 *   appSettings: { NODE_ENV: "production" },
 *   identity: { systemAssigned: true },
 * });
 * ```
 *
 * @resource
 */
export const WebApp = Resource<WebApp>("Azure.Web.WebApp");

const appName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 60, lowercase: true });

const getApp = (resourceGroup: string, name: string) =>
  Effect.flatMap(webClient, (client) =>
    orUndefinedIfNotFound(azure("webApps.get", () => client.webApps.get(resourceGroup, name))),
  );

const toAttrs = (resourceGroup: string, name: string, site: Site): WebAppAttributes => {
  const defaultHostName = site.defaultHostName ?? `${name}.azurewebsites.net`;
  return {
    name,
    webAppId: site.id!,
    resourceGroup,
    location: site.location,
    defaultHostName,
    url: `https://${defaultHostName}`,
    principalId: site.identity?.principalId,
    outboundIpAddresses: site.outboundIpAddresses,
    customDomainVerificationId: site.customDomainVerificationId,
    tags: userTags(site.tags),
  };
};

export const WebAppProvider = () =>
  Provider.succeed(WebApp, {
    stables: ["name", "webAppId", "resourceGroup", "location", "defaultHostName", "url"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds);
    }),

    list: () =>
      listOwned(
        "Microsoft.Web/sites",
        (r) =>
          getApp(r.resourceGroup, r.name).pipe(
            Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o)),
          ),
        (r) => r.kind?.includes("functionapp") !== true,
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* appName(id, olds.name));
      const observed = yield* getApp(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Web");
      const client = yield* webClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* appName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const identity = identityFor(news.identity);
      const httpsOnly = news.httpsOnly ?? true;
      const siteConfig = siteConfigFor(news);

      // Observe.
      let observed = yield* getApp(resourceGroup, name);
      const config =
        observed === undefined
          ? undefined
          : yield* azure("webApps.getConfiguration", () => client.webApps.getConfiguration(resourceGroup, name));

      // Ensure + sync the site itself. PUT is an upsert; skip it when in sync.
      const inSync = siteInSync(observed, config, {
        serverFarmId: news.serverFarmId,
        httpsOnly,
        identity,
        siteConfig,
        tagsDiffer: (observedTags) => tagsDiffer(observedTags, tags),
      });
      if (!inSync) {
        const location = yield* resolveLocation(resourceGroup, news.location, observed?.location ?? output?.location);
        observed = yield* azure("webApps.createOrUpdate", () =>
          client.webApps.createOrUpdate(resourceGroup, name, {
            location,
            kind: "app,linux",
            reserved: true,
            serverFarmId: news.serverFarmId,
            httpsOnly,
            identity,
            siteConfig,
            tags,
          }),
        );
      }

      // Sync app settings: Alchemy owns the full set.
      const desiredSettings = appSettingsFor(news);
      const current = yield* azure("webApps.listApplicationSettings", () =>
        client.webApps.listApplicationSettings(resourceGroup, name),
      );
      if (!sameSettings(current.properties, desiredSettings)) {
        yield* azure("webApps.updateApplicationSettings", () =>
          client.webApps.updateApplicationSettings(resourceGroup, name, { properties: desiredSettings }),
        );
      }

      // Slot-sticky setting names, only when given.
      if (news.slotSettingNames !== undefined) {
        const names = yield* azure("webApps.listSlotConfigurationNames", () =>
          client.webApps.listSlotConfigurationNames(resourceGroup, name),
        );
        if (!sameNames(names.appSettingNames, news.slotSettingNames)) {
          yield* azure("webApps.updateSlotConfigurationNames", () =>
            client.webApps.updateSlotConfigurationNames(resourceGroup, name, {
              appSettingNames: news.slotSettingNames,
              connectionStringNames: names.connectionStringNames ?? [],
              azureStorageConfigNames: names.azureStorageConfigNames ?? [],
            }),
          );
        }
      }
      return toAttrs(resourceGroup, name, observed!);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* webClient;
      yield* ignoreNotFound(
        azure("webApps.delete", () => client.webApps.delete(output.resourceGroup, output.name)),
      );
    }),
  });
