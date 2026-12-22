import type {
  ActionGroupResource,
  ArmRoleReceiver,
  AzureFunctionReceiver,
  EventHubReceiver,
  LogicAppReceiver,
  WebhookReceiver,
} from "@azure/arm-monitor";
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
  tagsDiffer,
  userTags,
} from "../Arm.ts";
import { armDiff } from "../internal/Diff.ts";
import { listOwned } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { monitorClient } from "./Client.ts";

export interface EmailReceiverProps {
  /** Receiver name, unique within the action group. */
  name: string;
  emailAddress: string;
  /** Send the common alert schema payload. @default false */
  useCommonAlertSchema?: boolean;
}

export interface SmsReceiverProps {
  /** Receiver name, unique within the action group. */
  name: string;
  /** Country code without `+`, e.g. `"1"`. */
  countryCode: string;
  phoneNumber: string;
}

export interface ActionGroupProps {
  /** Resource group to create the action group in. Changing it replaces the action group. */
  resourceGroup: string;
  /** Action group name (1-260 characters). Generated when omitted. Changing it replaces the action group. */
  name?: string;
  /**
   * Location of the action group: `"global"`, or a region to keep alert
   * processing in it. Changing it replaces the action group.
   * @default "global"
   */
  location?: string;
  /** Short name used in SMS and emails, at most 12 characters. @default derived from the name */
  shortName?: string;
  /** Whether receivers are notified. @default true */
  enabled?: boolean;
  /** Email receivers. Each address gets a confirmation email when added. */
  emailReceivers?: EmailReceiverProps[];
  /** SMS receivers. */
  smsReceivers?: SmsReceiverProps[];
  /** Webhook receivers (optionally with Entra ID auth). */
  webhookReceivers?: WebhookReceiver[];
  /** Function app HTTP trigger receivers. */
  azureFunctionReceivers?: AzureFunctionReceiver[];
  /** Logic app receivers. */
  logicAppReceivers?: LogicAppReceiver[];
  /** Event hub receivers. */
  eventHubReceivers?: EventHubReceiver[];
  /** Notify everyone holding an Azure built-in role (e.g. Owner) on the alerted resource's subscription. */
  armRoleReceivers?: ArmRoleReceiver[];
  /** User tags. */
  tags?: Record<string, string>;
}

export interface ActionGroupAttributes {
  /** Name of the action group. */
  name: string;
  /** ARM ID of the action group: pass it to an alert's `actionGroupIds` or a budget's `contactGroups`. */
  actionGroupId: string;
  /** Resource group of the action group. */
  resourceGroup: string;
  /** Location of the action group. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface ActionGroup extends Resource<
  "Azure.Monitor.ActionGroup",
  ActionGroupProps,
  ActionGroupAttributes,
  never,
  Providers
> {}

/**
 * An Azure Monitor action group (`Microsoft.Insights/actionGroups`): who to
 * notify, or what to call, when an alert or a budget threshold fires.
 *
 * ### Creating an Action Group
 * **Example:** Notify an on-call webhook and a team mailbox
 * ```typescript
 * const oncall = yield* Azure.Monitor.ActionGroup("oncall", {
 *   resourceGroup,
 *   shortName: "oncall",
 *   webhookReceivers: [{ name: "pager", serviceUri: "https://pager.example.com/hook", useCommonAlertSchema: true }],
 *   emailReceivers: [{ name: "team", emailAddress: "team@example.com" }],
 * });
 * ```
 *
 * @resource
 */
export const ActionGroup = Resource<ActionGroup>("Azure.Monitor.ActionGroup");

const groupName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 260 });

const getGroup = (resourceGroup: string, name: string) =>
  Effect.flatMap(monitorClient, (client) =>
    orUndefinedIfNotFound(azure("actionGroups.get", () => client.actionGroups.get(resourceGroup, name))),
  );

const RECEIVER_KEYS = [
  "emailReceivers",
  "smsReceivers",
  "webhookReceivers",
  "azureFunctionReceivers",
  "logicAppReceivers",
  "eventHubReceivers",
  "armRoleReceivers",
] as const;

type Receiver = { name: string } & Record<string, unknown>;

/** Azure echoes every receiver field (plus status): compare only the fields the program sets. */
const receiversInSync = (desired: Receiver[], observed: Receiver[]) => {
  if (desired.length !== observed.length) return false;
  const byName = new Map(observed.map((r) => [r.name.toLowerCase(), r]));
  return desired.every((want) => {
    const have = byName.get(want.name.toLowerCase());
    if (have === undefined) return false;
    return Object.entries({ useCommonAlertSchema: false, ...want }).every(([key, value]) => {
      const actual = have[key] ?? (key === "useCommonAlertSchema" ? false : undefined);
      return typeof value === "string" && typeof actual === "string"
        ? value.toLowerCase() === actual.toLowerCase()
        : JSON.stringify(value) === JSON.stringify(actual);
    });
  });
};

/** A short name from the full name: letters and digits, at most 12. */
const defaultShortName = (name: string) => name.replace(/[^a-zA-Z0-9]/g, "").slice(0, 12) || "alerts";

const toAttrs = (resourceGroup: string, name: string, g: ActionGroupResource): ActionGroupAttributes => ({
  name,
  actionGroupId: g.id!,
  resourceGroup,
  location: g.location,
  tags: userTags(g.tags),
});

export const ActionGroupProvider = () =>
  Provider.succeed(ActionGroup, {
    stables: ["name", "actionGroupId", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds);
    }),

    list: () =>
      listOwned("Microsoft.Insights/actionGroups", (r) =>
        getGroup(r.resourceGroup, r.name).pipe(Effect.map((g) => g && toAttrs(r.resourceGroup, r.name, g))),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* groupName(id, olds.name));
      const observed = yield* getGroup(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Insights");
      const client = yield* monitorClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* groupName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const shortName = news.shortName ?? defaultShortName(name);
      const enabled = news.enabled ?? true;
      const receivers = Object.fromEntries(RECEIVER_KEYS.map((key) => [key, (news[key] ?? []) as unknown as Receiver[]]));

      const observed = yield* getGroup(resourceGroup, name);
      const inSync =
        observed !== undefined &&
        observed.groupShortName === shortName &&
        (observed.enabled ?? true) === enabled &&
        RECEIVER_KEYS.every((key) =>
          receiversInSync(receivers[key]!, (observed[key] ?? []) as unknown as Receiver[]),
        ) &&
        !tagsDiffer(observed.tags, tags);
      if (inSync) return toAttrs(resourceGroup, name, observed);

      const group = yield* azure("actionGroups.createOrUpdate", () =>
        client.actionGroups.createOrUpdate(resourceGroup, name, {
          location: news.location ?? observed?.location ?? output?.location ?? "global",
          tags,
          groupShortName: shortName,
          enabled,
          ...(receivers as Partial<ActionGroupResource>),
        }),
      );
      return toAttrs(resourceGroup, name, group);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* monitorClient;
      yield* ignoreNotFound(
        azure("actionGroups.delete", () => client.actionGroups.delete(output.resourceGroup, output.name)),
      );
    }),
  });
