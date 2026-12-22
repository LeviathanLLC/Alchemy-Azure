import type { EmailServiceResource } from "@azure/arm-communication";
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
import { communicationClient } from "./Client.ts";

export interface EmailServiceProps {
  /** Resource group to create the email service in. Changing it replaces the service. */
  resourceGroup: string;
  /** Name (1-63 letters, digits and `-`). Generated when omitted. Changing it replaces the service. */
  name?: string;
  /**
   * Where data is stored at rest; must match the communication services
   * its domains are linked to. Changing it replaces the service.
   * @default "United States"
   */
  dataLocation?: string;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface EmailServiceAttributes {
  /** Name of the email service. */
  name: string;
  /** ARM ID of the email service. */
  emailServiceId: string;
  /** Resource group of the email service. */
  resourceGroup: string;
  /** Location (always `global`). */
  location: string;
  /** Data location. */
  dataLocation: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface EmailService extends Resource<
  "Azure.Communication.EmailService",
  EmailServiceProps,
  EmailServiceAttributes,
  never,
  Providers
> {}

/**
 * An Email Communication Service (`Microsoft.Communication/emailServices`):
 * the container for the domains email is sent from. Add domains with
 * `Azure.Communication.EmailDomain` and link them to an
 * `Azure.Communication.CommunicationService`.
 *
 * ### Creating an Email Service
 * **Example:** Email service in Europe
 * ```typescript
 * const email = yield* Azure.Communication.EmailService("email", {
 *   resourceGroup,
 *   dataLocation: "Europe",
 * });
 * ```
 *
 * @resource
 */
export const EmailService = Resource<EmailService>("Azure.Communication.EmailService");

const emailServiceName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 63, lowercase: true });

const getEmailService = (resourceGroup: string, name: string) =>
  Effect.flatMap(communicationClient, (client) =>
    orUndefinedIfNotFound(azure("emailServices.get", () => client.emailServices.get(resourceGroup, name))),
  );

const toAttrs = (resourceGroup: string, name: string, service: EmailServiceResource): EmailServiceAttributes => ({
  name,
  emailServiceId: service.id!,
  resourceGroup,
  location: service.location ?? "global",
  dataLocation: service.dataLocation ?? "",
  tags: userTags(service.tags),
});

export const EmailServiceProvider = () =>
  Provider.succeed(EmailService, {
    stables: ["name", "emailServiceId", "resourceGroup", "location", "dataLocation"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, ["dataLocation"]);
    }),

    list: () =>
      listOwned("Microsoft.Communication/emailServices", (r) =>
        getEmailService(r.resourceGroup, r.name).pipe(Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o))),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* emailServiceName(id, olds.name));
      const observed = yield* getEmailService(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Communication");
      const client = yield* communicationClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* emailServiceName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);

      let observed = yield* getEmailService(resourceGroup, name);
      if (observed === undefined || tagsDiffer(observed.tags, tags)) {
        observed = yield* azure("emailServices.createOrUpdate", () =>
          client.emailServices.createOrUpdate(resourceGroup, name, {
            location: "global",
            tags,
            dataLocation: observed?.dataLocation ?? news.dataLocation ?? "United States",
          }),
        );
      }
      return toAttrs(resourceGroup, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* communicationClient;
      yield* ignoreNotFound(
        azure("emailServices.delete", () => client.emailServices.delete(output.resourceGroup, output.name)),
      );
    }),
  });
