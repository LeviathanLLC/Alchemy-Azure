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

export interface FlexConsumptionPlanProps {
  /** Resource group to create the plan in. Changing it replaces the plan. */
  resourceGroup: string;
  /** Name of the plan (1-60 letters, digits and `-`). Generated when omitted. Changing it replaces the plan. */
  name?: string;
  /**
   * Location of the plan; must be a region that offers Flex Consumption.
   * Changing it replaces the plan.
   * @default the resource group's location
   */
  location?: string;
  /**
   * Spread instances across availability zones. Changing it replaces the plan.
   * @default false
   */
  zoneRedundant?: boolean;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface FlexConsumptionPlanAttributes {
  /** Name of the plan. */
  name: string;
  /** ARM ID of the plan: pass it as a Function App's `serverFarmId`. */
  appServicePlanId: string;
  /** Resource group of the plan. */
  resourceGroup: string;
  /** Location of the plan. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface FlexConsumptionPlan extends Resource<
  "Azure.Functions.FlexConsumptionPlan",
  FlexConsumptionPlanProps,
  FlexConsumptionPlanAttributes,
  never,
  Providers
> {}

/**
 * A Flex Consumption plan (`Microsoft.Web/serverfarms`, SKU `FC1`, tier
 * `FlexConsumption`): serverless, per-execution billing for Function Apps on
 * Linux, with scale to zero, VNet integration and per-app instance limits.
 *
 * This is its own resource rather than `Azure.Web.AppServicePlan` with
 * `sku: "FC1"` because a Flex plan has a fixed shape (`kind: "functionapp"`,
 * tier `FlexConsumption`, no worker count to scale), and a Function App never
 * creates a plan implicitly: you see and own every plan you pay for. One plan
 * can host several Function Apps.
 *
 * ### Creating a Plan
 * **Example:** Plan for Function Apps
 * ```typescript
 * const plan = yield* Azure.Functions.FlexConsumptionPlan("functions", {
 *   resourceGroup: group.resourceGroupName,
 * });
 * ```
 *
 * @resource
 */
export const FlexConsumptionPlan = Resource<FlexConsumptionPlan>("Azure.Functions.FlexConsumptionPlan");

const planName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 60 });

const getPlan = (resourceGroup: string, name: string) =>
  Effect.flatMap(webClient, (client) =>
    orUndefinedIfNotFound(azure("appServicePlans.get", () => client.appServicePlans.get(resourceGroup, name))),
  );

const toAttrs = (resourceGroup: string, name: string, plan: SdkAppServicePlan): FlexConsumptionPlanAttributes => ({
  name,
  appServicePlanId: plan.id!,
  resourceGroup,
  location: plan.location,
  tags: userTags(plan.tags),
});

export const FlexConsumptionPlanProvider = () =>
  Provider.succeed(FlexConsumptionPlan, {
    stables: ["name", "appServicePlanId", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, ["zoneRedundant"]);
    }),

    list: () =>
      listOwned(
        "Microsoft.Web/serverFarms",
        (r) =>
          getPlan(r.resourceGroup, r.name).pipe(
            Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o)),
          ),
        (r) => r.sku?.tier === "FlexConsumption",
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

      // Observe; the only mutable aspect of a Flex plan is its tags.
      const observed = yield* getPlan(resourceGroup, name);
      if (observed !== undefined && !tagsDiffer(observed.tags, tags)) {
        return toAttrs(resourceGroup, name, observed);
      }
      // PUT is an idempotent upsert (creates the plan or rewrites its tags).
      const location = yield* resolveLocation(resourceGroup, news.location, observed?.location ?? output?.location);
      const plan = yield* azure("appServicePlans.createOrUpdate", () =>
        client.appServicePlans.createOrUpdate(resourceGroup, name, {
          location,
          kind: "functionapp",
          reserved: true,
          zoneRedundant: news.zoneRedundant ?? false,
          sku: { name: "FC1", tier: "FlexConsumption" },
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
