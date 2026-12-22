import type { AppServicePlan as SdkAppServicePlan } from "@azure/arm-appservice";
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

export interface AppServicePlanProps {
  /** Resource group to create the plan in. Changing it replaces the plan. */
  resourceGroup: string;
  /** Name of the plan (1-60 letters, digits and `-`). Generated when omitted. Changing it replaces the plan. */
  name?: string;
  /**
   * Location of the plan. Changing it replaces the plan.
   * @default the resource group's location
   */
  location?: string;
  /**
   * Pricing tier, e.g. `F1`, `B1`, `S1`, `P0v3`, `P1v3`. Can be changed in place.
   * @default "B1"
   */
  sku?: string;
  /**
   * Operating system of the workers. Changing it replaces the plan.
   * @default "linux"
   */
  os?: "linux" | "windows";
  /**
   * Number of workers.
   * @default 1
   */
  capacity?: number;
  /**
   * Spread workers across availability zones (Premium v3 and up, at least 3
   * workers). Changing it replaces the plan.
   * @default false
   */
  zoneRedundant?: boolean;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface AppServicePlanAttributes {
  /** Name of the plan. */
  name: string;
  /** ARM ID of the plan: pass it as a Web App's `serverFarmId`. */
  appServicePlanId: string;
  /** Resource group of the plan. */
  resourceGroup: string;
  /** Location of the plan. */
  location: string;
  /** Pricing tier. */
  sku: string;
  /** Operating system of the workers. */
  os: "linux" | "windows";
  /** User tags. */
  tags: Record<string, string>;
}

export interface AppServicePlan extends Resource<
  "Azure.Web.AppServicePlan",
  AppServicePlanProps,
  AppServicePlanAttributes,
  never,
  Providers
> {}

/**
 * An App Service plan (`Microsoft.Web/serverfarms`): the workers that run
 * Web Apps.
 *
 * ### Creating a Plan
 * **Example:** Linux Basic plan
 * ```typescript
 * const plan = yield* Azure.Web.AppServicePlan("plan", {
 *   resourceGroup: group.resourceGroupName,
 *   sku: "B1",
 * });
 * ```
 *
 * @resource
 */
export const AppServicePlan = Resource<AppServicePlan>("Azure.Web.AppServicePlan");

const planName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 60 });

const getPlan = (resourceGroup: string, name: string) =>
  Effect.flatMap(webClient, (client) =>
    orUndefinedIfNotFound(azure("appServicePlans.get", () => client.appServicePlans.get(resourceGroup, name))),
  );

const toAttrs = (resourceGroup: string, name: string, plan: SdkAppServicePlan): AppServicePlanAttributes => ({
  name,
  appServicePlanId: plan.id!,
  resourceGroup,
  location: plan.location,
  sku: plan.sku?.name ?? "",
  os: plan.reserved ? "linux" : "windows",
  tags: userTags(plan.tags),
});

export const AppServicePlanProvider = () =>
  Provider.succeed(AppServicePlan, {
    stables: ["name", "appServicePlanId", "resourceGroup", "location", "os"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, ["os", "zoneRedundant"]);
    }),

    list: () =>
      listOwned(
        "Microsoft.Web/serverFarms",
        (r) =>
          getPlan(r.resourceGroup, r.name).pipe(
            Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o)),
          ),
        (r) => r.sku?.tier !== "FlexConsumption",
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* planName(id, olds.name));
      const observed = yield* getPlan(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Web");
      const client = yield* webClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* planName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const sku = news.sku ?? "B1";
      const capacity = news.capacity ?? 1;
      const linux = (news.os ?? "linux") === "linux";

      const observed = yield* getPlan(resourceGroup, name);
      const inSync =
        observed !== undefined &&
        observed.sku?.name?.toLowerCase() === sku.toLowerCase() &&
        (observed.sku?.capacity ?? 1) === capacity &&
        !tagsDiffer(observed.tags, tags);
      if (inSync) return toAttrs(resourceGroup, name, observed);

      // PUT is an idempotent upsert: it creates the plan or scales it.
      const location = yield* resolveLocation(resourceGroup, news.location, observed?.location ?? output?.location);
      const plan = yield* azure("appServicePlans.createOrUpdate", () =>
        client.appServicePlans.createOrUpdate(resourceGroup, name, {
          location,
          kind: linux ? "linux" : "app",
          reserved: linux,
          zoneRedundant: news.zoneRedundant ?? false,
          sku: { name: sku, capacity },
          tags,
        }),
      );
      return toAttrs(resourceGroup, name, plan);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* webClient;
      yield* ignoreNotFound(
        azure("appServicePlans.delete", () => client.appServicePlans.delete(output.resourceGroup, output.name)),
      );
    }),
  });
