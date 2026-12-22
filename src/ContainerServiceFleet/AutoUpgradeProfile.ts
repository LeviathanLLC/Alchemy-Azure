import type { AutoUpgradeProfile as SdkProfile } from "@azure/arm-containerservicefleet";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, orUndefinedIfNotFound, sameName } from "../Arm.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { fleetClient } from "./Client.ts";
import { canonical, fleetChildName, retryBusy } from "./internal.ts";

export interface AutoUpgradeProfileProps {
  /** Resource group of the fleet. Changing it replaces the profile. */
  resourceGroup: string;
  /** Name of the fleet. Changing it replaces the profile. */
  fleet: string;
  /**
   * Name of the profile: lowercase letters, digits and hyphens, at most 50
   * characters. Generated when omitted. Changing it replaces the profile.
   */
  name?: string;
  /**
   * What triggers an update run: a new `Stable` or `Rapid` Kubernetes
   * version, a new `NodeImage`, a `SecurityPatch`, or a new patch of
   * `TargetKubernetesVersion`.
   */
  channel: "Stable" | "Rapid" | "NodeImage" | "TargetKubernetesVersion" | "SecurityPatch";
  /** ARM ID of the `UpdateStrategy` the runs follow. @default all members at once */
  updateStrategyId?: string;
  /** Node images: the `Latest` per region, or one `Consistent` image everywhere. @default "Latest" */
  nodeImageSelection?: "Latest" | "Consistent";
  /** Kubernetes minor version, e.g. `"1.33"`, for the `TargetKubernetesVersion` channel. */
  targetKubernetesVersion?: string;
  /** Stay on long-term-support versions (`TargetKubernetesVersion` channel). @default false */
  longTermSupport?: boolean;
  /** Pause the profile: no update runs are created. @default false */
  disabled?: boolean;
}

export interface AutoUpgradeProfileAttributes {
  /** Name of the profile. */
  name: string;
  /** ARM ID of the profile. */
  profileId: string;
  /** Resource group of the fleet. */
  resourceGroup: string;
  /** Name of the fleet. */
  fleet: string;
}

export interface AutoUpgradeProfile extends Resource<
  "Azure.ContainerServiceFleet.AutoUpgradeProfile",
  AutoUpgradeProfileProps,
  AutoUpgradeProfileAttributes,
  never,
  Providers
> {}

/**
 * Automatic upgrades of a fleet's members
 * (`Microsoft.ContainerService/fleets/autoUpgradeProfiles`): when a new
 * version reaches the channel, Fleet Manager starts an update run that
 * follows the strategy. Set the members' own `autoUpgrade` channel to
 * `none` so the cluster and the fleet don't both upgrade them.
 *
 * ### Fleet-Wide Upgrades
 * **Example:** Stable Kubernetes upgrades rolled out in stages
 * ```typescript
 * yield* Azure.ContainerServiceFleet.AutoUpgradeProfile("stable", {
 *   resourceGroup: fleet.resourceGroup,
 *   fleet: fleet.fleetName,
 *   channel: "Stable",
 *   updateStrategyId: strategy.strategyId,
 *   nodeImageSelection: "Consistent",
 * });
 * ```
 *
 * @resource
 */
export const AutoUpgradeProfile = Resource<AutoUpgradeProfile>("Azure.ContainerServiceFleet.AutoUpgradeProfile");

const profileName = (id: string, name: string | undefined) => fleetChildName(id, name, 50);

const getProfile = (resourceGroup: string, fleet: string, name: string) =>
  Effect.flatMap(fleetClient, (client) =>
    orUndefinedIfNotFound(
      azure("autoUpgradeProfiles.get", () => client.autoUpgradeProfiles.get(resourceGroup, fleet, name)),
    ),
  );

/** The settings of a profile, normalized for comparison. */
export const profileView = (p: SdkProfile["properties"]) =>
  canonical({
    channel: p?.channel,
    strategy: p?.updateStrategyId?.toLowerCase() ?? null,
    nodeImage: p?.nodeImageSelection?.type ?? "Latest",
    target: p?.targetKubernetesVersion ?? null,
    lts: p?.longTermSupport ?? false,
    disabled: p?.disabled ?? false,
  });

const toAttrs = (resourceGroup: string, fleet: string, name: string, p: SdkProfile): AutoUpgradeProfileAttributes => ({
  name,
  profileId: p.id!,
  resourceGroup,
  fleet,
});

export const AutoUpgradeProfileProvider = () =>
  Provider.succeed(AutoUpgradeProfile, {
    stables: ["name", "profileId", "resourceGroup", "fleet"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      const pinned = typeof n.name === "string";
      for (const [key, current] of [
        ["name", output.name],
        ["resourceGroup", output.resourceGroup],
        ["fleet", output.fleet],
      ] as const) {
        if (n[key] === undefined) continue;
        if (!isResolved(n[key]) || !sameName(n[key] as string, current))
          return { action: "replace", deleteFirst: pinned } as const;
      }
      return undefined;
    }),

    // Untagged child of the fleet: deleted with it, nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const fleet = output?.fleet ?? olds.fleet;
      const name = output?.name ?? (yield* profileName(id, olds.name));
      const observed = yield* getProfile(resourceGroup, fleet, name);
      return observed === undefined ? undefined : toAttrs(resourceGroup, fleet, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* fleetClient;
      const { resourceGroup, fleet } = news;
      const name = news.name ?? output?.name ?? (yield* profileName(id, undefined));
      const properties: NonNullable<SdkProfile["properties"]> = {
        channel: news.channel,
        updateStrategyId: news.updateStrategyId,
        nodeImageSelection: { type: news.nodeImageSelection ?? "Latest" },
        targetKubernetesVersion: news.targetKubernetesVersion,
        longTermSupport: news.longTermSupport ?? false,
        disabled: news.disabled ?? false,
      };
      const observed = yield* getProfile(resourceGroup, fleet, name);
      if (observed !== undefined && profileView(observed.properties) === profileView(properties)) {
        return toAttrs(resourceGroup, fleet, name, observed);
      }
      const written = yield* azure("autoUpgradeProfiles.createOrUpdate", () =>
        client.autoUpgradeProfiles.createOrUpdate(resourceGroup, fleet, name, { properties }),
      ).pipe(retryBusy);
      return toAttrs(resourceGroup, fleet, name, written);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* fleetClient;
      yield* ignoreNotFound(
        azure("autoUpgradeProfiles.delete", () =>
          client.autoUpgradeProfiles.delete(output.resourceGroup, output.fleet, output.name),
        ),
      ).pipe(retryBusy);
    }),
  });
