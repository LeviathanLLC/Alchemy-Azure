import type { Site } from "@azure/arm-appservice";
import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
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
  sameName,
  tagsDiffer,
  userTags,
} from "../Arm.ts";
import { webClient } from "../Clients.ts";
import { armDiff } from "../internal/Diff.ts";
import { listOwned } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import {
  appSettingsFor,
  identityFor,
  sameSettings,
  siteConfigFor,
  siteInSync,
  type SiteSettingsProps,
} from "./internal/Site.ts";

export interface DeploymentSlotProps extends SiteSettingsProps {
  /** Resource group of the web app. Changing it replaces the slot. */
  resourceGroup: string;
  /** Name of the web app (`app.name`). Changing it replaces the slot. */
  webAppName: string;
  /**
   * Slot name, e.g. `staging`; the slot is served at
   * `https://<app>-<slot>.azurewebsites.net`. Generated when omitted.
   * Changing it replaces the slot.
   */
  name?: string;
  /**
   * ARM ID of the App Service plan that runs the slot.
   * @default the web app's plan
   */
  serverFarmId?: string;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface DeploymentSlotAttributes {
  /** Name of the slot. */
  name: string;
  /** Name of the slot (alias of `name`). */
  slotName: string;
  /** Name of the web app. */
  webAppName: string;
  /** ARM ID of the slot. */
  slotId: string;
  /** Resource group of the web app. */
  resourceGroup: string;
  /** Location of the slot (the web app's). */
  location: string;
  /** Default host name, `<app>-<slot>.azurewebsites.net`. */
  defaultHostName: string;
  /** `https://<defaultHostName>`. */
  url: string;
  /** Object ID of the system-assigned identity, if enabled. */
  principalId: string | undefined;
  /** User tags. */
  tags: Record<string, string>;
}

export interface DeploymentSlot extends Resource<
  "Azure.Web.DeploymentSlot",
  DeploymentSlotProps,
  DeploymentSlotAttributes,
  never,
  Providers
> {}

/**
 * A deployment slot of a Linux web app (`Microsoft.Web/sites/slots`): a live
 * copy of the app with its own host name, settings and identity, for staging
 * a release before swapping it into production. Slots need a Standard,
 * Premium or Isolated App Service plan.
 *
 * Slot settings are managed like the app's: Alchemy owns the full set of app
 * settings. Mark settings that must not move with a swap through the web
 * app's `slotSettingNames`.
 *
 * ### Creating a Slot
 * **Example:** Staging slot with its own settings
 * ```typescript
 * const plan = yield* Azure.Web.AppServicePlan("plan", {
 *   resourceGroup: group.resourceGroupName,
 *   sku: "S1",
 * });
 * const app = yield* Azure.Web.WebApp("site", {
 *   resourceGroup: group.resourceGroupName,
 *   serverFarmId: plan.appServicePlanId,
 *   linuxFxVersion: "NODE|22-lts",
 *   appSettings: { STAGE: "production" },
 *   slotSettingNames: ["STAGE"],
 * });
 * const staging = yield* Azure.Web.DeploymentSlot("staging", {
 *   resourceGroup: group.resourceGroupName,
 *   webAppName: app.name,
 *   name: "staging",
 *   linuxFxVersion: "NODE|22-lts",
 *   appSettings: { STAGE: "staging" },
 * });
 * ```
 *
 * @resource
 */
export const DeploymentSlot = Resource<DeploymentSlot>("Azure.Web.DeploymentSlot");

const slotName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 20, lowercase: true });

const getSlot = (resourceGroup: string, app: string, slot: string) =>
  Effect.flatMap(webClient, (client) =>
    orUndefinedIfNotFound(azure("webApps.getSlot", () => client.webApps.getSlot(resourceGroup, app, slot))),
  );

const toAttrs = (resourceGroup: string, app: string, name: string, site: Site): DeploymentSlotAttributes => {
  const defaultHostName = site.defaultHostName ?? `${app}-${name}.azurewebsites.net`;
  return {
    name,
    slotName: name,
    webAppName: app,
    slotId: site.id!,
    resourceGroup,
    location: site.location,
    defaultHostName,
    url: `https://${defaultHostName}`,
    principalId: site.identity?.principalId,
    tags: userTags(site.tags),
  };
};

export const DeploymentSlotProvider = () =>
  Provider.succeed(DeploymentSlot, {
    stables: ["name", "slotName", "webAppName", "slotId", "resourceGroup", "location", "defaultHostName", "url"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      if (output === undefined) return undefined;
      const app = (news as { webAppName?: unknown }).webAppName;
      if (app !== undefined && (!isResolved(app) || !sameName(app as string, output.webAppName)))
        return { action: "replace", deleteFirst: typeof (news as { name?: unknown }).name === "string" } as const;
      return armDiff(news, output, olds);
    }),

    list: () =>
      listOwned("Microsoft.Web/sites/slots", (r) =>
        getSlot(r.resourceGroup, r.parents[0]!, r.name).pipe(
          Effect.map((o) => o && toAttrs(r.resourceGroup, r.parents[0]!, r.name, o)),
        ),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const app = output?.webAppName ?? olds.webAppName;
      const name = output?.name ?? (yield* slotName(id, olds.name));
      const observed = yield* getSlot(resourceGroup, app, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, app, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Web");
      const client = yield* webClient;
      const { resourceGroup, webAppName: app } = news;
      const name = news.name ?? output?.name ?? (yield* slotName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const identity = identityFor(news.identity);
      const httpsOnly = news.httpsOnly ?? true;
      const siteConfig = siteConfigFor(news);

      let observed = yield* getSlot(resourceGroup, app, name);
      const config =
        observed === undefined
          ? undefined
          : yield* azure("webApps.getConfigurationSlot", () =>
              client.webApps.getConfigurationSlot(resourceGroup, app, name),
            );
      // A slot runs on the app's plan unless told otherwise.
      const serverFarmId =
        news.serverFarmId ??
        observed?.serverFarmId ??
        (yield* azure("webApps.get", () => client.webApps.get(resourceGroup, app))).serverFarmId!;

      const inSync = siteInSync(observed, config, {
        serverFarmId,
        httpsOnly,
        identity,
        siteConfig,
        tagsDiffer: (observedTags) => tagsDiffer(observedTags, tags),
      });
      if (!inSync) {
        const location =
          observed?.location ??
          (yield* azure("webApps.get", () => client.webApps.get(resourceGroup, app))).location;
        observed = yield* azure("webApps.createOrUpdateSlot", () =>
          client.webApps.createOrUpdateSlot(resourceGroup, app, name, {
            location,
            kind: "app,linux",
            reserved: true,
            serverFarmId,
            httpsOnly,
            identity,
            siteConfig,
            tags,
          }),
        );
      }

      // Alchemy owns the full set of the slot's app settings.
      const desiredSettings = appSettingsFor(news);
      const current = yield* azure("webApps.listApplicationSettingsSlot", () =>
        client.webApps.listApplicationSettingsSlot(resourceGroup, app, name),
      );
      if (!sameSettings(current.properties, desiredSettings)) {
        yield* azure("webApps.updateApplicationSettingsSlot", () =>
          client.webApps.updateApplicationSettingsSlot(resourceGroup, app, name, { properties: desiredSettings }),
        );
      }
      return toAttrs(resourceGroup, app, name, observed!);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* webClient;
      yield* ignoreNotFound(
        azure("webApps.deleteSlot", () => client.webApps.deleteSlot(output.resourceGroup, output.webAppName, output.name)),
      );
    }),
  });
