import type { SenderUsernameResource } from "@azure/arm-communication";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, ignoreNotFound, orUndefinedIfNotFound, sameName } from "../Arm.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { communicationClient } from "./Client.ts";

export interface SenderUsernameProps {
  /** Resource group of the email service. Changing it replaces the sender. */
  resourceGroup: string;
  /** Name of the email service. Changing it replaces the sender. */
  emailService: string;
  /** Name of the domain (`EmailDomain.name`). Changing it replaces the sender. */
  domain: string;
  /** The local part of the address, e.g. `"notifications"`. Changing it replaces the sender. */
  username: string;
  /** Display name in the `From` header. */
  displayName?: string;
}

export interface SenderUsernameAttributes {
  /** The local part of the address. */
  username: string;
  /** ARM ID of the sender username. */
  senderUsernameId: string;
  /** Display name. */
  displayName: string;
  /** Resource group of the email service. */
  resourceGroup: string;
  /** Name of the email service. */
  emailService: string;
  /** Name of the domain. */
  domain: string;
}

export interface SenderUsername extends Resource<
  "Azure.Communication.SenderUsername",
  SenderUsernameProps,
  SenderUsernameAttributes,
  never,
  Providers
> {}

/**
 * A sender address on an email domain
 * (`Microsoft.Communication/emailServices/domains/senderUsernames`): mail
 * can be sent from `<username>@<domain>`. Azure-managed domains come with
 * `DoNotReply`. Sender usernames carry no tags, so an existing one with the
 * same username is adopted silently.
 *
 * ### Creating a Sender Username
 * **Example:** `notifications@` with a display name
 * ```typescript
 * yield* Azure.Communication.SenderUsername("notifications", {
 *   resourceGroup,
 *   emailService: email.name,
 *   domain: domain.name,
 *   username: "notifications",
 *   displayName: "Contoso Notifications",
 * });
 * ```
 *
 * @resource
 */
export const SenderUsername = Resource<SenderUsername>("Azure.Communication.SenderUsername");

const getSender = (resourceGroup: string, emailService: string, domain: string, username: string) =>
  Effect.flatMap(communicationClient, (client) =>
    orUndefinedIfNotFound(
      azure("senderUsernames.get", () => client.senderUsernames.get(resourceGroup, emailService, domain, username)),
    ),
  );

const toAttrs = (props: { resourceGroup: string; emailService: string; domain: string; username: string }, sender: SenderUsernameResource): SenderUsernameAttributes => ({
  username: props.username,
  senderUsernameId: sender.id!,
  displayName: sender.displayName ?? "",
  resourceGroup: props.resourceGroup,
  emailService: props.emailService,
  domain: props.domain,
});

export const SenderUsernameProvider = () =>
  Provider.succeed(SenderUsername, {
    stables: ["username", "senderUsernameId", "resourceGroup", "emailService", "domain"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      for (const [key, current] of [
        ["resourceGroup", output.resourceGroup],
        ["emailService", output.emailService],
        ["domain", output.domain],
        ["username", output.username],
      ] as const) {
        if (!isResolved(n[key])) return { action: "replace", deleteFirst: true } as const;
        if (typeof n[key] !== "string" || !sameName(n[key] as string, current))
          return { action: "replace", deleteFirst: true } as const;
      }
      return undefined;
    }),

    // Child of the domain: deleted with it, nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ olds, output }) {
      const props = output ?? olds;
      const observed = yield* getSender(props.resourceGroup, props.emailService, props.domain, props.username);
      return observed === undefined ? undefined : toAttrs(props, observed);
    }),

    reconcile: Effect.fn(function* ({ news }) {
      const client = yield* communicationClient;
      const { resourceGroup, emailService, domain, username } = news;
      const displayName = news.displayName ?? "";
      let observed = yield* getSender(resourceGroup, emailService, domain, username);
      if (observed === undefined || (observed.displayName ?? "") !== displayName) {
        observed = yield* azure("senderUsernames.createOrUpdate", () =>
          client.senderUsernames.createOrUpdate(resourceGroup, emailService, domain, username, {
            username,
            ...(displayName ? { displayName } : {}),
          }),
        );
      }
      return toAttrs(news, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* communicationClient;
      yield* ignoreNotFound(
        azure("senderUsernames.delete", () =>
          client.senderUsernames.delete(output.resourceGroup, output.emailService, output.domain, output.username),
        ),
      );
    }),
  });
