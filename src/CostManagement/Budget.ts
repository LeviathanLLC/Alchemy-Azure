import type { Budget as SdkBudget, BudgetFilter, Notification } from "@azure/arm-consumption";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, orUndefinedIfNotFound, physicalName, sameName } from "../Arm.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { consumptionClient } from "./Client.ts";

export interface BudgetNotification {
  /** Percentage of `amount` (0-1000) at which to notify. */
  threshold: number;
  /** @default "GreaterThan" */
  operator?: "GreaterThan" | "GreaterThanOrEqualTo" | "EqualTo";
  /** Compare actual spend, or the forecast for the period. @default "Actual" */
  thresholdType?: "Actual" | "Forecasted";
  /** Email addresses to notify. */
  contactEmails?: string[];
  /** Built-in roles on the scope to notify, e.g. `["Owner", "Contributor"]`. */
  contactRoles?: string[];
  /** ARM IDs of action groups to notify (`Azure.Monitor.ActionGroup`'s `actionGroupId`). */
  contactGroups?: string[];
  /** @default true */
  enabled?: boolean;
  /** Language of the email, e.g. `"en-us"`. @default Azure's default */
  locale?: string;
}

export interface BudgetProps {
  /**
   * Scope whose cost the budget tracks: a subscription (`/subscriptions/<id>`)
   * or resource group ID (`group.resourceGroupId`). Changing it replaces the budget.
   */
  scope: string;
  /** Budget name (1-63 letters, digits, `-` and `_`). Generated when omitted. Changing it replaces the budget. */
  name?: string;
  /** Spend limit per period, in the billing currency. */
  amount: number;
  /** Period after which spend resets. @default "Monthly" */
  timeGrain?: "Monthly" | "Quarterly" | "Annually";
  /**
   * First day tracked, `YYYY-MM-01` (Azure requires the first of a month).
   * @default the first of the month the budget is created in (kept on later deploys)
   */
  startDate?: string;
  /** Last day tracked, `YYYY-MM-DD`. @default 10 years after the start (Azure's default) */
  endDate?: string;
  /** Alerts, keyed by a name you choose (e.g. `"actual80"`). @default {} */
  notifications?: Record<string, BudgetNotification>;
  /** Narrow the tracked cost by dimensions (e.g. `ResourceId`, `MeterCategory`) or tags. */
  filter?: BudgetFilter;
}

export interface BudgetAttributes {
  /** Name of the budget. */
  name: string;
  /** ARM ID of the budget. */
  budgetId: string;
  /** Scope whose cost the budget tracks. */
  scope: string;
  /** First day tracked, `YYYY-MM-DD`. */
  startDate: string;
  /** Last day tracked, `YYYY-MM-DD`. */
  endDate: string;
}

export interface Budget extends Resource<
  "Azure.CostManagement.Budget",
  BudgetProps,
  BudgetAttributes,
  never,
  Providers
> {}

/**
 * A cost budget (`Microsoft.Consumption/budgets`) on a subscription or a
 * resource group: emails people, roles or action groups when actual or
 * forecast spend crosses a percentage of the amount. A budget only notifies;
 * it never stops resources.
 *
 * Budgets carry no tags, so an existing budget with the same name on the
 * same scope is adopted silently, and `alchemy nuke` doesn't list them.
 * Cost data, and so the alerts, lag usage by up to a day.
 *
 * ### Creating a Budget
 * **Example:** Monthly budget on a resource group
 * ```typescript
 * yield* Azure.CostManagement.Budget("dev-budget", {
 *   scope: group.resourceGroupId,
 *   amount: 50,
 *   notifications: {
 *     actual80: { threshold: 80, contactRoles: ["Owner"] },
 *     forecast100: { threshold: 100, thresholdType: "Forecasted", contactGroups: [oncall.actionGroupId] },
 *   },
 * });
 * ```
 *
 * @resource
 */
export const Budget = Resource<Budget>("Azure.CostManagement.Budget");

const budgetName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 63 });

const getBudget = (scope: string, name: string) =>
  Effect.flatMap(consumptionClient, (client) =>
    orUndefinedIfNotFound(azure("budgets.get", () => client.budgets.get(uri(scope), name))),
  );

/** The SDK puts the scope after a `/` of its own. */
const uri = (scope: string) => scope.replace(/^\/+/, "");

/** `YYYY-MM-DD` of a date (UTC). */
const day = (date: Date | undefined) => (date === undefined ? "" : date.toISOString().slice(0, 10));

/** The first of the current month (UTC), `YYYY-MM-01`. */
const firstOfThisMonth = () => `${new Date().toISOString().slice(0, 7)}-01`;

const lowerSorted = (values: string[] | undefined) => (values ?? []).map((v) => v.toLowerCase()).sort();

const notificationView = (n: Notification) => ({
  enabled: n.enabled,
  operator: n.operator,
  threshold: Number(n.threshold),
  thresholdType: n.thresholdType ?? "Actual",
  emails: lowerSorted(n.contactEmails),
  roles: lowerSorted(n.contactRoles),
  groups: lowerSorted(n.contactGroups),
});

/** The budget as compared: Azure fills defaults and may change key casing. */
const view = (b: SdkBudget, news: BudgetProps) => ({
  amount: Number(b.amount),
  timeGrain: b.timeGrain,
  startDate: day(b.timePeriod?.startDate),
  endDate: news.endDate === undefined ? "" : day(b.timePeriod?.endDate),
  notifications: Object.entries(b.notifications ?? {})
    .map(([key, n]) => ({
      key: key.toLowerCase(),
      ...notificationView(n),
      locale: news.notifications?.[key]?.locale === undefined ? "" : String(n.locale ?? "").toLowerCase(),
    }))
    .sort((x, y) => x.key.localeCompare(y.key)),
  filter: news.filter === undefined ? null : JSON.stringify(b.filter ?? {}),
});

const desiredBudget = (news: BudgetProps, startDate: string, eTag: string | undefined): SdkBudget => ({
  ...(eTag ? { eTag } : {}),
  category: "Cost",
  amount: news.amount,
  timeGrain: news.timeGrain ?? "Monthly",
  timePeriod: {
    startDate: new Date(`${startDate}T00:00:00Z`),
    ...(news.endDate ? { endDate: new Date(`${news.endDate}T00:00:00Z`) } : {}),
  },
  ...(news.filter ? { filter: news.filter } : {}),
  notifications: Object.fromEntries(
    Object.entries(news.notifications ?? {}).map(([key, n]) => [
      key,
      {
        enabled: n.enabled ?? true,
        operator: n.operator ?? "GreaterThan",
        threshold: n.threshold,
        thresholdType: n.thresholdType ?? "Actual",
        contactEmails: n.contactEmails ?? [],
        ...(n.contactRoles ? { contactRoles: n.contactRoles } : {}),
        ...(n.contactGroups ? { contactGroups: n.contactGroups } : {}),
        ...(n.locale ? { locale: n.locale } : {}),
      } satisfies Notification,
    ]),
  ),
});

const toAttrs = (scope: string, name: string, b: SdkBudget): BudgetAttributes => ({
  name,
  budgetId: b.id ?? `${scope}/providers/Microsoft.Consumption/budgets/${name}`,
  scope,
  startDate: day(b.timePeriod?.startDate),
  endDate: day(b.timePeriod?.endDate),
});

export const BudgetProvider = () =>
  Provider.succeed(Budget, {
    stables: ["name", "budgetId", "scope"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      const pinned = typeof n.name === "string";
      for (const [key, current] of [
        ["name", output.name],
        ["scope", output.scope],
      ] as const) {
        if (n[key] === undefined) continue;
        if (!isResolved(n[key]) || !sameName(n[key] as string, current))
          return { action: "replace", deleteFirst: pinned } as const;
      }
      return undefined;
    }),

    // Budgets carry no tags: nuke can't tell Alchemy's from anyone else's.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const scope = output?.scope ?? olds.scope;
      const name = output?.name ?? (yield* budgetName(id, olds.name));
      const observed = yield* getBudget(scope, name);
      return observed === undefined ? undefined : toAttrs(scope, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* consumptionClient;
      const { scope } = news;
      const name = news.name ?? output?.name ?? (yield* budgetName(id, undefined));

      const observed = yield* getBudget(scope, name);
      // Keep the start date a budget was created with: "this month" moves on.
      const startDate = news.startDate ?? (day(observed?.timePeriod?.startDate) || output?.startDate || firstOfThisMonth());
      const desired = desiredBudget(news, startDate, observed?.eTag);
      const inSync =
        observed !== undefined && JSON.stringify(view(observed, news)) === JSON.stringify(view(desired, news));
      if (inSync) return toAttrs(scope, name, observed);

      const budget = yield* azure("budgets.createOrUpdate", () => client.budgets.createOrUpdate(uri(scope), name, desired));
      return toAttrs(scope, name, budget);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* consumptionClient;
      yield* ignoreNotFound(azure("budgets.delete", () => client.budgets.delete(uri(output.scope), output.name)));
    }),
  });
