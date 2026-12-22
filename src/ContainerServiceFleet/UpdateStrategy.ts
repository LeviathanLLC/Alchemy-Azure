import type {
  FleetUpdateStrategy as SdkStrategy,
  GateConfiguration,
  UpdateRunStrategy,
} from "@azure/arm-containerservicefleet";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, orUndefinedIfNotFound, sameName } from "../Arm.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { fleetClient } from "./Client.ts";
import { canonical, fleetChildName, retryBusy } from "./internal.ts";

/** A gate an update run waits on before or after a stage or group. */
export interface UpdateGateProps {
  /** `Approval` waits until someone approves the gate; `ScheduledStart` until a set time. */
  type: "Approval" | "ScheduledStart";
  /** Name shown for the gate. */
  displayName?: string;
  /** When a `ScheduledStart` gate opens. */
  scheduledStart?: {
    /** Day of the week, e.g. `"Monday"`. */
    startDay: string;
    /** Time of day, `HH:mm`. */
    startTime: string;
    /** UTC offset, e.g. `"+00:00"`. */
    utcOffset: string;
  };
}

/** A group of members updated together within a stage. */
export interface UpdateGroupProps {
  /** Name of the group: members join it with `FleetMember`'s `group`. */
  name: string;
  /** Members updated at once, a count (`"3"`) or percentage (`"25%"`). @default all */
  maxConcurrency?: string;
  /** Gates before the group starts. */
  beforeGates?: UpdateGateProps[];
  /** Gates after the group finishes. */
  afterGates?: UpdateGateProps[];
}

/** A stage of an update run: its groups update in parallel, stages run in order. */
export interface UpdateStageProps {
  /** Name of the stage. */
  name: string;
  /** Groups updated in this stage. */
  groups?: UpdateGroupProps[];
  /** Seconds to wait after the stage before the next one starts. */
  afterStageWaitInSeconds?: number;
  /** Groups updated at once, a count or percentage. @default all */
  maxConcurrency?: string;
  /** Gates before the stage starts. */
  beforeGates?: UpdateGateProps[];
  /** Gates after the stage finishes. */
  afterGates?: UpdateGateProps[];
}

export interface UpdateStrategyProps {
  /** Resource group of the fleet. Changing it replaces the strategy. */
  resourceGroup: string;
  /** Name of the fleet. Changing it replaces the strategy. */
  fleet: string;
  /**
   * Name of the strategy: lowercase letters, digits and hyphens, at most 50
   * characters. Generated when omitted. Changing it replaces the strategy.
   */
  name?: string;
  /** Stages, run in order. */
  stages: UpdateStageProps[];
}

export interface UpdateStrategyAttributes {
  /** Name of the strategy. */
  name: string;
  /** ARM ID of the strategy: pass it to `AutoUpgradeProfile`'s `updateStrategyId`. */
  strategyId: string;
  /** Resource group of the fleet. */
  resourceGroup: string;
  /** Name of the fleet. */
  fleet: string;
}

export interface UpdateStrategy extends Resource<
  "Azure.ContainerServiceFleet.UpdateStrategy",
  UpdateStrategyProps,
  UpdateStrategyAttributes,
  never,
  Providers
> {}

/**
 * A reusable order for updating a fleet's members
 * (`Microsoft.ContainerService/fleets/updateStrategies`): stages run in
 * order, groups within a stage in parallel, with optional waits and
 * approval or scheduled gates between them.
 *
 * ### Staged Rollout
 * **Example:** Canary first, then production after an hour and an approval
 * ```typescript
 * const strategy = yield* Azure.ContainerServiceFleet.UpdateStrategy("staged", {
 *   resourceGroup: fleet.resourceGroup,
 *   fleet: fleet.fleetName,
 *   stages: [
 *     { name: "canary", groups: [{ name: "canary" }], afterStageWaitInSeconds: 3600 },
 *     { name: "prod", groups: [{ name: "prod" }], beforeGates: [{ type: "Approval", displayName: "Ship it" }] },
 *   ],
 * });
 * ```
 *
 * @resource
 */
export const UpdateStrategy = Resource<UpdateStrategy>("Azure.ContainerServiceFleet.UpdateStrategy");

const strategyName = (id: string, name: string | undefined) => fleetChildName(id, name, 50);

const getStrategy = (resourceGroup: string, fleet: string, name: string) =>
  Effect.flatMap(fleetClient, (client) =>
    orUndefinedIfNotFound(
      azure("fleetUpdateStrategies.get", () => client.fleetUpdateStrategies.get(resourceGroup, fleet, name)),
    ),
  );

const gates = (list: UpdateGateProps[] | undefined): GateConfiguration[] | undefined =>
  list?.map((g) => ({
    type: g.type,
    displayName: g.displayName,
    scheduledStartConfiguration: g.scheduledStart,
  }));

/** The SDK shape of the desired strategy. */
export const toStrategy = (stages: UpdateStageProps[]): UpdateRunStrategy => ({
  stages: stages.map((s) => ({
    name: s.name,
    groups: s.groups?.map((g) => ({
      name: g.name,
      maxConcurrency: g.maxConcurrency,
      beforeGates: gates(g.beforeGates),
      afterGates: gates(g.afterGates),
    })),
    afterStageWaitInSeconds: s.afterStageWaitInSeconds,
    maxConcurrency: s.maxConcurrency,
    beforeGates: gates(s.beforeGates),
    afterGates: gates(s.afterGates),
  })),
});

/** A strategy normalized for comparison: absent and empty lists and zero waits are the same. */
export const strategyView = (strategy: UpdateRunStrategy | undefined) => {
  const gateView = (list: GateConfiguration[] | undefined) =>
    (list ?? []).map((g) => ({
      type: g.type,
      displayName: g.displayName ?? null,
      scheduled: g.scheduledStartConfiguration ?? null,
    }));
  return canonical(
    (strategy?.stages ?? []).map((s) => ({
      name: s.name,
      groups: (s.groups ?? []).map((g) => ({
        name: g.name,
        maxConcurrency: g.maxConcurrency ?? null,
        before: gateView(g.beforeGates),
        after: gateView(g.afterGates),
      })),
      wait: s.afterStageWaitInSeconds ?? 0,
      maxConcurrency: s.maxConcurrency ?? null,
      before: gateView(s.beforeGates),
      after: gateView(s.afterGates),
    })),
  );
};

const toAttrs = (resourceGroup: string, fleet: string, name: string, s: SdkStrategy): UpdateStrategyAttributes => ({
  name,
  strategyId: s.id!,
  resourceGroup,
  fleet,
});

export const UpdateStrategyProvider = () =>
  Provider.succeed(UpdateStrategy, {
    stables: ["name", "strategyId", "resourceGroup", "fleet"],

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
      const name = output?.name ?? (yield* strategyName(id, olds.name));
      const observed = yield* getStrategy(resourceGroup, fleet, name);
      return observed === undefined ? undefined : toAttrs(resourceGroup, fleet, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* fleetClient;
      const { resourceGroup, fleet } = news;
      const name = news.name ?? output?.name ?? (yield* strategyName(id, undefined));
      const strategy = toStrategy(news.stages);
      const observed = yield* getStrategy(resourceGroup, fleet, name);
      if (observed !== undefined && strategyView(observed.properties?.strategy) === strategyView(strategy)) {
        return toAttrs(resourceGroup, fleet, name, observed);
      }
      const written = yield* azure("fleetUpdateStrategies.createOrUpdate", () =>
        client.fleetUpdateStrategies.createOrUpdate(resourceGroup, fleet, name, { properties: { strategy } }),
      ).pipe(retryBusy);
      return toAttrs(resourceGroup, fleet, name, written);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* fleetClient;
      yield* ignoreNotFound(
        azure("fleetUpdateStrategies.delete", () =>
          client.fleetUpdateStrategies.delete(output.resourceGroup, output.fleet, output.name),
        ),
      ).pipe(retryBusy);
    }),
  });
