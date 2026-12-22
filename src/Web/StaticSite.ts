import type { StaticSiteARMResource } from "@azure/arm-appservice";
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
import { WebSiteManagementClient } from "@azure/arm-appservice";
import { client } from "../Clients.ts";
import { armDiff } from "../internal/Diff.ts";
import { listOwned } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";

export interface StaticSiteProps {
  /** Resource group to create the site in. Changing it replaces the site. */
  resourceGroup: string;
  /** Name of the site. Generated when omitted. Changing it replaces the site. */
  name?: string;
  /**
   * Region of the site's control plane and managed functions (content is
   * served globally): one of `westus2`, `centralus`, `eastus2`,
   * `westeurope`, `eastasia`. Changing it replaces the site.
   * @default the resource group's location
   */
  location?: string;
  /** `Free`, or `Standard` for custom auth, private endpoints and an SLA. @default "Free" */
  sku?: "Free" | "Standard";
  /** Settings for the site's managed functions (API). `Redacted` values stay out of logs. */
  appSettings?: Record<string, string | Redacted.Redacted<string>>;
  /** Create preview environments for pull requests. @default true */
  stagingEnvironments?: boolean;
  /** Let `staticwebapp.config.json` change the site's configuration. @default true */
  allowConfigFileUpdates?: boolean;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface StaticSiteAttributes {
  /** Name of the site. */
  name: string;
  /** ARM ID of the site. */
  staticSiteId: string;
  /** Resource group of the site. */
  resourceGroup: string;
  /** Location of the site. */
  location: string;
  /** Default host name, `<generated>.azurestaticapps.net`. */
  defaultHostname: string;
  /** `https://<defaultHostname>`. */
  url: string;
  /**
   * Deployment token for uploading content
   * (`swa deploy --deployment-token`, or the `Azure/static-web-apps-deploy` action).
   */
  deploymentToken: Redacted.Redacted<string>;
  /** User tags. */
  tags: Record<string, string>;
}

export interface StaticSite extends Resource<
  "Azure.Web.StaticSite",
  StaticSiteProps,
  StaticSiteAttributes,
  never,
  Providers
> {}

/**
 * An Azure Static Web App (`Microsoft.Web/staticSites`): static content on
 * a global edge plus optional managed functions. Upload content with its
 * `deploymentToken`.
 *
 * ### Creating a Static Web App
 * **Example:** Free site, deployed from CI with the SWA CLI
 * ```typescript
 * const site = yield* Azure.Web.StaticSite("site", { resourceGroup, location: "westeurope" });
 * // swa deploy ./dist --deployment-token <site.deploymentToken>
 * ```
 *
 * @resource
 */
export const StaticSite = Resource<StaticSite>("Azure.Web.StaticSite");

/**
 * `@azure/arm-appservice` 19 speaks API 2026-08-01, which `staticSites` doesn't
 * serve yet (ARM: NoRegisteredProviderFound; newest supported 2025-05-01).
 */
const STATIC_SITES_API_VERSION = "2025-05-01";

const webClient = client(
  `web@${STATIC_SITES_API_VERSION}`,
  (credential, subscriptionId, options) =>
    new WebSiteManagementClient(credential, subscriptionId, { ...options, apiVersion: STATIC_SITES_API_VERSION }),
);

const siteName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 60 });

const getSite = (resourceGroup: string, name: string) =>
  Effect.flatMap(webClient, (client) =>
    orUndefinedIfNotFound(azure("staticSites.getStaticSite", () => client.staticSites.getStaticSite(resourceGroup, name))),
  );

const deploymentToken = (resourceGroup: string, name: string) =>
  Effect.flatMap(webClient, (client) =>
    azure("staticSites.listStaticSiteSecrets", () => client.staticSites.listStaticSiteSecrets(resourceGroup, name)),
  ).pipe(Effect.map((secrets) => Redacted.make(secrets.properties?.apiKey ?? "")));

const reveal = (v: string | Redacted.Redacted<string>) => (Redacted.isRedacted(v) ? Redacted.value(v) : v);

const toAttrs = (
  resourceGroup: string,
  name: string,
  site: StaticSiteARMResource,
  token: Redacted.Redacted<string>,
): StaticSiteAttributes => ({
  name,
  staticSiteId: site.id!,
  resourceGroup,
  location: site.location,
  defaultHostname: site.defaultHostname ?? "",
  url: `https://${site.defaultHostname ?? ""}`,
  deploymentToken: token,
  tags: userTags(site.tags),
});

export const StaticSiteProvider = () =>
  Provider.succeed(StaticSite, {
    stables: ["name", "staticSiteId", "resourceGroup", "location", "defaultHostname", "url"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds);
    }),

    list: () =>
      listOwned("Microsoft.Web/staticSites", (r) =>
        Effect.gen(function* () {
          const site = yield* getSite(r.resourceGroup, r.name);
          if (site === undefined) return undefined;
          return toAttrs(r.resourceGroup, r.name, site, yield* deploymentToken(r.resourceGroup, r.name));
        }),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* siteName(id, olds.name));
      const observed = yield* getSite(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed, yield* deploymentToken(resourceGroup, name));
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Web");
      const client = yield* webClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* siteName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const sku = news.sku ?? "Free";
      const stagingEnvironmentPolicy = (news.stagingEnvironments ?? true) ? "Enabled" : "Disabled";
      const allowConfigFileUpdates = news.allowConfigFileUpdates ?? true;

      // Observe.
      let observed = yield* getSite(resourceGroup, name);
      const inSync =
        observed !== undefined &&
        observed.sku?.name === sku &&
        (observed.stagingEnvironmentPolicy ?? "Enabled") === stagingEnvironmentPolicy &&
        (observed.allowConfigFileUpdates ?? true) === allowConfigFileUpdates &&
        !tagsDiffer(observed.tags, tags);

      // Ensure + sync: PUT is an upsert.
      if (!inSync) {
        const location = yield* resolveLocation(resourceGroup, news.location, observed?.location ?? output?.location);
        observed = yield* azure("staticSites.createOrUpdateStaticSite", () =>
          client.staticSites.createOrUpdateStaticSite(resourceGroup, name, {
            location,
            tags,
            sku: { name: sku, tier: sku },
            stagingEnvironmentPolicy,
            allowConfigFileUpdates,
          }),
        );
      }

      // Sync app settings: Alchemy owns the full set.
      const desiredSettings = Object.fromEntries(
        Object.entries(news.appSettings ?? {}).map(([key, value]) => [key, reveal(value)]),
      );
      const current = yield* azure("staticSites.listStaticSiteAppSettings", () =>
        client.staticSites.listStaticSiteAppSettings(resourceGroup, name),
      );
      const sorted = (r: Record<string, string> | undefined) => JSON.stringify(Object.entries(r ?? {}).sort());
      if (sorted(current.properties) !== sorted(desiredSettings)) {
        yield* azure("staticSites.createOrUpdateStaticSiteAppSettings", () =>
          client.staticSites.createOrUpdateStaticSiteAppSettings(resourceGroup, name, { properties: desiredSettings }),
        );
      }

      return toAttrs(resourceGroup, name, observed!, yield* deploymentToken(resourceGroup, name));
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* webClient;
      yield* ignoreNotFound(
        azure("staticSites.deleteStaticSite", () => client.staticSites.deleteStaticSite(output.resourceGroup, output.name)),
      );
    }),
  });
