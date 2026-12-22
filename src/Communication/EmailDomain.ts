import type { DnsRecord, DomainResource } from "@azure/arm-communication";
import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import {
  azure,
  desiredTags,
  ignoreNotFound,
  isOwned,
  orUndefinedIfNotFound,
  sameName,
  tagsDiffer,
  userTags,
} from "../Arm.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { communicationClient } from "./Client.ts";

export interface EmailDomainProps {
  /** Resource group of the email service. Changing it replaces the domain. */
  resourceGroup: string;
  /** Name of the email service. Changing it replaces the domain. */
  emailService: string;
  /**
   * `AzureManaged`: a free `<guid>.azurecomm.net` domain, ready at once.
   * `CustomerManaged`: your own domain, which sends once the DNS records in
   * `verificationRecords` exist and verification has run. Changing it
   * replaces the domain.
   * @default "AzureManaged"
   */
  domainManagement?: "AzureManaged" | "CustomerManaged" | "CustomerManagedInExchangeOnline";
  /**
   * The domain, e.g. `"mail.contoso.com"`. Azure-managed domains are always
   * named `AzureManagedDomain`, the default. Changing it replaces the domain.
   */
  name?: string;
  /** Track opens and clicks. Not available on Azure-managed domains. @default "Disabled" */
  userEngagementTracking?: "Enabled" | "Disabled";
  /** User tags. */
  tags?: Record<string, string>;
}

/** A DNS record Azure asks for to verify a customer-managed domain. */
export interface EmailVerificationRecord {
  /** Record type: `TXT` or `CNAME`. */
  type: string;
  /**
   * Record name as Azure gives it: the full domain for the `domain` and
   * `spf` TXT records, a name relative to the domain for the DKIM CNAMEs.
   */
  name: string;
  /** Record value. */
  value: string;
  /** Suggested TTL in seconds. */
  ttl: number;
}

export interface EmailDomainAttributes {
  /** Name of the domain resource. */
  name: string;
  /** ARM ID of the domain: link it with `CommunicationService.linkedDomains`. */
  domainId: string;
  /** Resource group of the email service. */
  resourceGroup: string;
  /** Name of the email service. */
  emailService: string;
  /** How the domain is managed. */
  domainManagement: string;
  /** Domain shown in the `From` header, e.g. `<guid>.azurecomm.net`. */
  fromSenderDomain: string;
  /** Domain of the `MAIL FROM` (envelope) address: send from `<username>@<mailFromSenderDomain>`. */
  mailFromSenderDomain: string;
  /**
   * DNS records to create for a customer-managed domain (`domain`, `spf`,
   * `dkim`, `dkim2`; Azure gives no `dmarc` record), e.g. with
   * `Azure.Network.DnsRecordSet`.
   * Empty for Azure-managed domains.
   */
  verificationRecords: Record<string, EmailVerificationRecord>;
  /** Verification status by record (`Verified`, `NotStarted`, ...). */
  verificationStates: Record<string, string>;
  /** User tags. */
  tags: Record<string, string>;
}

export interface EmailDomain extends Resource<
  "Azure.Communication.EmailDomain",
  EmailDomainProps,
  EmailDomainAttributes,
  never,
  Providers
> {}

/**
 * A domain of an email service
 * (`Microsoft.Communication/emailServices/domains`) that email is sent
 * from. Link it to a communication service with
 * `CommunicationService.linkedDomains`.
 *
 * A customer-managed domain only sends once Azure has verified the DNS
 * records in `verificationRecords`; starting verification is left to you
 * (portal or `az communication email domain initiate-verification`), since
 * it only succeeds once those records resolve publicly.
 *
 * ### Creating an Email Domain
 * **Example:** Customer-managed domain with its records in Azure DNS
 * ```typescript
 * const domain = yield* Azure.Communication.EmailDomain("mail", {
 *   resourceGroup,
 *   emailService: email.name,
 *   domainManagement: "CustomerManaged",
 *   name: "mail.contoso.com",
 * });
 * yield* Azure.Network.DnsRecordSet("mail-verify", {
 *   resourceGroup,
 *   zone: "contoso.com",
 *   name: "mail",
 *   TXT: [domain.verificationRecords.domain.value, domain.verificationRecords.spf.value],
 * });
 * ```
 *
 * @resource
 */
export const EmailDomain = Resource<EmailDomain>("Azure.Communication.EmailDomain");

const AZURE_MANAGED_NAME = "AzureManagedDomain";

const domainName = (props: { name?: string; domainManagement?: string }) =>
  props.name ?? AZURE_MANAGED_NAME;

const getDomain = (resourceGroup: string, emailService: string, name: string) =>
  Effect.flatMap(communicationClient, (client) =>
    orUndefinedIfNotFound(azure("domains.get", () => client.domains.get(resourceGroup, emailService, name))),
  );

const toRecord = (r: DnsRecord | undefined): EmailVerificationRecord | undefined =>
  r?.value === undefined ? undefined : { type: r.type ?? "", name: r.name ?? "", value: r.value, ttl: r.ttl ?? 3600 };

const toAttrs = (resourceGroup: string, emailService: string, name: string, domain: DomainResource): EmailDomainAttributes => ({
  name,
  domainId: domain.id!,
  resourceGroup,
  emailService,
  domainManagement: domain.domainManagement ?? "",
  fromSenderDomain: domain.fromSenderDomain ?? "",
  mailFromSenderDomain: domain.mailFromSenderDomain ?? "",
  verificationRecords: Object.fromEntries(
    Object.entries(domain.verificationRecords ?? {})
      .map(([k, r]) => [k, toRecord(r as DnsRecord)] as const)
      .filter((e): e is readonly [string, EmailVerificationRecord] => e[1] !== undefined),
  ),
  verificationStates: Object.fromEntries(
    Object.entries(domain.verificationStates ?? {})
      .filter(([, s]) => s?.status !== undefined)
      .map(([k, s]) => [k, String(s!.status)]),
  ),
  tags: userTags(domain.tags),
});

export const EmailDomainProvider = () =>
  Provider.succeed(EmailDomain, {
    stables: ["name", "domainId", "resourceGroup", "emailService", "domainManagement", "fromSenderDomain", "mailFromSenderDomain"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      const replace = { action: "replace", deleteFirst: true } as const;
      for (const [key, current] of [
        ["resourceGroup", output.resourceGroup],
        ["emailService", output.emailService],
      ] as const) {
        if (!isResolved(n[key])) return replace;
        if (typeof n[key] !== "string" || !sameName(n[key] as string, current)) return replace;
      }
      if (!isResolved(n.name) || !isResolved(n.domainManagement)) return undefined;
      if (!sameName(domainName(n as { name?: string }), output.name)) return replace;
      if ((n.domainManagement ?? "AzureManaged") !== (olds?.domainManagement ?? "AzureManaged")) return replace;
      return undefined;
    }),

    // Child of the email service: deleted with it, nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const emailService = output?.emailService ?? olds.emailService;
      const name = output?.name ?? domainName(olds);
      const observed = yield* getDomain(resourceGroup, emailService, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, emailService, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news }) {
      const client = yield* communicationClient;
      const { resourceGroup, emailService } = news;
      const name = domainName(news);
      const domainManagement = news.domainManagement ?? "AzureManaged";
      const userEngagementTracking = news.userEngagementTracking ?? "Disabled";
      const tags = yield* desiredTags(id, news.tags);

      let observed = yield* getDomain(resourceGroup, emailService, name);
      const inSync =
        observed !== undefined &&
        (observed.userEngagementTracking ?? "Disabled") === userEngagementTracking &&
        !tagsDiffer(observed.tags, tags);
      if (!inSync) {
        observed = yield* azure("domains.createOrUpdate", () =>
          client.domains.createOrUpdate(resourceGroup, emailService, name, {
            location: "global",
            tags,
            domainManagement: observed?.domainManagement ?? domainManagement,
            userEngagementTracking,
          }),
        );
      }
      return toAttrs(resourceGroup, emailService, name, observed!);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* communicationClient;
      yield* ignoreNotFound(
        azure("domains.delete", () => client.domains.delete(output.resourceGroup, output.emailService, output.name)),
      );
    }),
  });
