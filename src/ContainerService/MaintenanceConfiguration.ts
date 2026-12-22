import type { MaintenanceConfiguration as SdkMaintenanceConfiguration } from "@azure/arm-containerservice";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, orUndefinedIfNotFound } from "../Arm.ts";
import { armDiff } from "../internal/Diff.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { retryBusy } from "./AgentPool.ts";
import { containerServiceClient } from "./Client.ts";

export type WeekDay = "Monday" | "Tuesday" | "Wednesday" | "Thursday" | "Friday" | "Saturday" | "Sunday";

/** When a maintenance window recurs. Set exactly one. */
export interface MaintenanceSchedule {
  /** Every `intervalDays` days. */
  daily?: { intervalDays: number };
  /** Every `intervalWeeks` weeks on `dayOfWeek`. */
  weekly?: { intervalWeeks?: number; dayOfWeek: WeekDay };
  /** Every `intervalMonths` months on day `dayOfMonth`. */
  absoluteMonthly?: { intervalMonths?: number; dayOfMonth: number };
  /** Every `intervalMonths` months on e.g. the `First` `Monday`. */
  relativeMonthly?: {
    intervalMonths?: number;
    weekIndex: "First" | "Second" | "Third" | "Fourth" | "Last";
    dayOfWeek: WeekDay;
  };
}

export interface MaintenanceConfigurationProps {
  /** Resource group of the cluster. Changing it replaces the configuration. */
  resourceGroup: string;
  /** Name of the cluster. Changing it replaces the configuration. */
  cluster: string;
  /**
   * Which maintenance the window applies to:
   * - `aksManagedAutoUpgradeSchedule`: cluster upgrades from `autoUpgrade.channel`.
   * - `aksManagedNodeOSUpgradeSchedule`: node OS updates from `autoUpgrade.nodeOS`.
   * - `default`: AKS's own weekly releases (set `timeInWeek` instead of `schedule`).
   *
   * Changing it replaces the configuration.
   */
  name: "aksManagedAutoUpgradeSchedule" | "aksManagedNodeOSUpgradeSchedule" | "default";
  /** Recurrence, for the two `aksManaged*` windows. */
  schedule?: MaintenanceSchedule;
  /** Length of the window, 4-24 hours. @default 4 */
  durationHours?: number;
  /** Start time, `HH:mm`. @default "00:00" */
  startTime?: string;
  /** UTC offset of `startTime`, e.g. `"+01:00"`. @default "+00:00" */
  utcOffset?: string;
  /** First day the window applies, `YYYY-MM-DD`. @default the day it's created */
  startDate?: string;
  /** Date ranges (`YYYY-MM-DD`, inclusive) without maintenance, e.g. a code freeze. */
  notAllowedDates?: { start: string; end: string }[];
  /** For `default`: allowed days and hours (0-23, UTC). */
  timeInWeek?: { day: WeekDay; hourSlots: number[] }[];
  /** For `default`: time ranges (ISO 8601) without maintenance. */
  notAllowedTime?: { start: string; end: string }[];
}

export interface MaintenanceConfigurationAttributes {
  /** Name of the configuration. */
  name: string;
  /** ARM ID of the configuration. */
  maintenanceConfigurationId: string;
  /** Name of the cluster. */
  cluster: string;
  /** Resource group of the cluster. */
  resourceGroup: string;
}

export interface MaintenanceConfiguration extends Resource<
  "Azure.ContainerService.MaintenanceConfiguration",
  MaintenanceConfigurationProps,
  MaintenanceConfigurationAttributes,
  never,
  Providers
> {}

/**
 * A planned maintenance window of an AKS cluster
 * (`Microsoft.ContainerService/managedClusters/maintenanceConfigurations`):
 * when automatic cluster upgrades and node OS updates may run.
 *
 * ### Scheduling Upgrades
 * **Example:** Upgrades on Sunday nights, node OS patches every night, none over the holidays
 * ```typescript
 * yield* Azure.ContainerService.MaintenanceConfiguration("upgrades", {
 *   resourceGroup: cluster.resourceGroup,
 *   cluster: cluster.clusterName,
 *   name: "aksManagedAutoUpgradeSchedule",
 *   schedule: { weekly: { dayOfWeek: "Sunday" } },
 *   startTime: "01:00",
 *   durationHours: 4,
 *   notAllowedDates: [{ start: "2026-12-20", end: "2027-01-03" }],
 * });
 * yield* Azure.ContainerService.MaintenanceConfiguration("node-os", {
 *   resourceGroup: cluster.resourceGroup,
 *   cluster: cluster.clusterName,
 *   name: "aksManagedNodeOSUpgradeSchedule",
 *   schedule: { daily: { intervalDays: 1 } },
 *   startTime: "02:00",
 * });
 * ```
 *
 * @resource
 */
export const MaintenanceConfiguration = Resource<MaintenanceConfiguration>(
  "Azure.ContainerService.MaintenanceConfiguration",
);

const getConfig = (resourceGroup: string, cluster: string, name: string) =>
  Effect.flatMap(containerServiceClient, (client) =>
    orUndefinedIfNotFound(
      azure("maintenanceConfigurations.get", () => client.maintenanceConfigurations.get(resourceGroup, cluster, name)),
    ),
  );

const day = (d: Date | string | undefined) =>
  d === undefined ? undefined : (d instanceof Date ? d.toISOString() : d).slice(0, 10);
const instant = (d: Date | string | undefined) =>
  d === undefined ? undefined : new Date(d).toISOString();

const desiredConfig = (news: MaintenanceConfigurationProps): SdkMaintenanceConfiguration => {
  if (news.name === "default") {
    return {
      timeInWeek: (news.timeInWeek ?? []).map((t) => ({ day: t.day, hourSlots: t.hourSlots })),
      notAllowedTime: (news.notAllowedTime ?? []).map((t) => ({ start: new Date(t.start), end: new Date(t.end) })),
    };
  }
  const s = news.schedule ?? { weekly: { dayOfWeek: "Sunday" } };
  return {
    maintenanceWindow: {
      schedule: {
        ...(s.daily ? { daily: { intervalDays: s.daily.intervalDays } } : {}),
        ...(s.weekly ? { weekly: { intervalWeeks: s.weekly.intervalWeeks ?? 1, dayOfWeek: s.weekly.dayOfWeek } } : {}),
        ...(s.absoluteMonthly
          ? { absoluteMonthly: { intervalMonths: s.absoluteMonthly.intervalMonths ?? 1, dayOfMonth: s.absoluteMonthly.dayOfMonth } }
          : {}),
        ...(s.relativeMonthly
          ? {
              relativeMonthly: {
                intervalMonths: s.relativeMonthly.intervalMonths ?? 1,
                weekIndex: s.relativeMonthly.weekIndex,
                dayOfWeek: s.relativeMonthly.dayOfWeek,
              },
            }
          : {}),
      },
      durationHours: news.durationHours ?? 4,
      startTime: news.startTime ?? "00:00",
      utcOffset: news.utcOffset ?? "+00:00",
      ...(news.startDate !== undefined ? { startDate: new Date(`${news.startDate}T00:00:00Z`) } : {}),
      notAllowedDates: (news.notAllowedDates ?? []).map((d) => ({
        start: new Date(`${d.start}T00:00:00Z`),
        end: new Date(`${d.end}T00:00:00Z`),
      })),
    },
  };
};

/** The configuration, normalized for comparison. The start date is only compared when pinned. */
export const configView = (c: SdkMaintenanceConfiguration, startDatePinned: boolean) => {
  const w = c.maintenanceWindow;
  const s = w?.schedule;
  return JSON.stringify({
    timeInWeek: (c.timeInWeek ?? [])
      .map((t) => `${t.day}:${[...(t.hourSlots ?? [])].sort((a, b) => a - b).join(",")}`)
      .sort(),
    notAllowedTime: (c.notAllowedTime ?? []).map((t) => `${instant(t.start)}/${instant(t.end)}`).sort(),
    window: w
      ? {
          daily: s?.daily ? s.daily.intervalDays : null,
          weekly: s?.weekly ? `${s.weekly.intervalWeeks}/${s.weekly.dayOfWeek}` : null,
          absoluteMonthly: s?.absoluteMonthly ? `${s.absoluteMonthly.intervalMonths}/${s.absoluteMonthly.dayOfMonth}` : null,
          relativeMonthly: s?.relativeMonthly
            ? `${s.relativeMonthly.intervalMonths}/${s.relativeMonthly.weekIndex}/${s.relativeMonthly.dayOfWeek}`
            : null,
          duration: w.durationHours,
          start: w.startTime,
          offset: w.utcOffset ?? "+00:00",
          startDate: startDatePinned ? (day(w.startDate) ?? null) : null,
          notAllowed: (w.notAllowedDates ?? []).map((d) => `${day(d.start)}/${day(d.end)}`).sort(),
        }
      : null,
  });
};

const toAttrs = (resourceGroup: string, cluster: string, name: string, c: SdkMaintenanceConfiguration) => ({
  name,
  maintenanceConfigurationId: c.id!,
  cluster,
  resourceGroup,
});

export const MaintenanceConfigurationProvider = () =>
  Provider.succeed(MaintenanceConfiguration, {
    stables: ["name", "maintenanceConfigurationId", "cluster", "resourceGroup"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, ["cluster"]);
    }),

    // Untagged child of the cluster, deleted with it: nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const cluster = output?.cluster ?? olds.cluster;
      const name = output?.name ?? olds.name;
      const observed = yield* getConfig(resourceGroup, cluster, name);
      return observed === undefined ? undefined : toAttrs(resourceGroup, cluster, name, observed);
    }),

    reconcile: Effect.fn(function* ({ news }) {
      const client = yield* containerServiceClient;
      const { resourceGroup, cluster, name } = news;
      const desired = desiredConfig(news);
      const pinned = news.startDate !== undefined;
      const observed = yield* getConfig(resourceGroup, cluster, name);
      if (observed !== undefined && configView(observed, pinned) === configView(desired, pinned)) {
        return toAttrs(resourceGroup, cluster, name, observed);
      }
      // Keep the start date Azure chose, so an update doesn't move it.
      const startDate = observed?.maintenanceWindow?.startDate;
      const body =
        desired.maintenanceWindow && !pinned && startDate
          ? { ...desired, maintenanceWindow: { ...desired.maintenanceWindow, startDate } }
          : desired;
      const config = yield* azure("maintenanceConfigurations.createOrUpdate", () =>
        client.maintenanceConfigurations.createOrUpdate(resourceGroup, cluster, name, body),
      ).pipe(retryBusy);
      return toAttrs(resourceGroup, cluster, name, config);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* containerServiceClient;
      yield* ignoreNotFound(
        azure("maintenanceConfigurations.delete", () =>
          client.maintenanceConfigurations.delete(output.resourceGroup, output.cluster, output.name),
        ),
      ).pipe(retryBusy);
    }),
  });
