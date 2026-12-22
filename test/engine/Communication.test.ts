/**
 * Communication Services, email services, Azure- and customer-managed email
 * domains and sender usernames, through the real Alchemy engine against the
 * in-memory fake ARM.
 */
import * as Test from "@alchemy.run/test/Bun";
import { afterAll, expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Azure from "../../src/index.ts";
import { startFakeArm } from "../support/FakeArm.ts";

const arm = startFakeArm({
  enrich: (path, body) => {
    const lower = path.toLowerCase();
    const props = body.properties;
    const name = path.split("/").at(-1)!;
    if (/microsoft\.communication\/communicationservices\/[^/]+$/.test(lower)) {
      props.hostName ??= `${name}.unitedstates.communication.azure.com`;
      props.immutableResourceId ??= crypto.randomUUID();
    } else if (/\/emailservices\/[^/]+\/domains\/[^/]+$/.test(lower)) {
      const managed = props.domainManagement === "AzureManaged";
      const domain = managed ? `${crypto.randomUUID()}.azurecomm.net` : name;
      props.fromSenderDomain ??= domain;
      props.mailFromSenderDomain ??= domain;
      if (!managed) {
        props.verificationRecords ??= {
          Domain: { type: "TXT", name: "@", value: "ms-domain-verification=abc", ttl: 3600 },
          SPF: { type: "TXT", name: "@", value: "v=spf1 include:spf.protection.outlook.com -all", ttl: 3600 },
          DKIM: { type: "CNAME", name: "selector1-azurecomm-prod-net._domainkey", value: "selector1.example", ttl: 3600 },
        };
        props.verificationStates ??= { Domain: { status: "NotStarted" } };
      }
    }
  },
  handle: ({ method, path }) => {
    if (method === "POST" && path.toLowerCase().endsWith("/listkeys")) {
      return Response.json({
        primaryKey: "primary-key",
        primaryConnectionString: "endpoint=https://x.communication.azure.com/;accesskey=primary-key",
      });
    }
    return undefined;
  },
});
afterAll(() => arm.stop());

const { test } = Test.make({
  providers: Azure.providers().pipe(
    Layer.provide(
      Azure.fromCredential(arm.credential, {
        subscriptionId: arm.subscriptionId,
        resourceManagerEndpoint: arm.url,
        location: "eastus",
      }),
    ),
  ),
});

const program = (o: { team: string; displayName: string; linkCustom: boolean; tracking: "Enabled" | "Disabled" }) =>
  Effect.gen(function* () {
    const group = yield* Azure.Resources.ResourceGroup("rg");
    const resourceGroup = group.resourceGroupName;
    const email = yield* Azure.Communication.EmailService("email", { resourceGroup });
    const managed = yield* Azure.Communication.EmailDomain("azure-domain", { resourceGroup, emailService: email.name });
    const custom = yield* Azure.Communication.EmailDomain("custom-domain", {
      resourceGroup,
      emailService: email.name,
      domainManagement: "CustomerManaged",
      name: "mail.example.com",
      userEngagementTracking: o.tracking,
    });
    const sender = yield* Azure.Communication.SenderUsername("notifications", {
      resourceGroup,
      emailService: email.name,
      domain: managed.name,
      username: "notifications",
      displayName: o.displayName,
    });
    const acs = yield* Azure.Communication.CommunicationService("acs", {
      resourceGroup,
      linkedDomains: o.linkCustom ? [managed.domainId, custom.domainId] : [managed.domainId],
      tags: { team: o.team },
    });
    return {
      endpoint: acs.endpoint,
      connectionString: acs.primaryConnectionString,
      immutableId: acs.immutableResourceId,
      managedDomain: managed.mailFromSenderDomain,
      managedRecords: managed.verificationRecords,
      customRecords: custom.verificationRecords,
      sender: sender.username,
    };
  });

test.provider(
  "communication services and email",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const v1 = { team: "a", displayName: "Contoso", linkCustom: true, tracking: "Disabled" as const };
      const out = yield* stack.deploy(program(v1));
      expect(out.endpoint).toMatch(/^https:\/\/[^.]+\.unitedstates\.communication\.azure\.com\/$/);
      expect(Redacted.value(out.connectionString)).toMatch(/^endpoint=/);
      expect(out.managedDomain).toMatch(/\.azurecomm\.net$/);
      expect(out.managedRecords).toEqual({});
      expect(out.customRecords.domain.value).toBe("ms-domain-verification=abc");
      expect(out.sender).toBe("notifications");

      const find = (fragment: string) => [...arm.resources.entries()].find(([k]) => k.includes(fragment))?.[1];
      expect(find("/communicationservices/").properties.linkedDomains).toHaveLength(2);
      expect(find("/communicationservices/").location).toBe("global");

      let mark = arm.writes.length;
      yield* stack.deploy(program(v1), { force: true });
      expect(arm.writes.slice(mark)).toEqual([]);

      mark = arm.writes.length;
      const updated = yield* stack.deploy(
        program({ team: "b", displayName: "Contoso Alerts", linkCustom: false, tracking: "Enabled" }),
      );
      expect(updated.immutableId).toBe(out.immutableId);
      expect(arm.writes.slice(mark).filter((w) => w.startsWith("DELETE"))).toEqual([]);
      expect(find("/communicationservices/").properties.linkedDomains).toHaveLength(1);
      expect(find("/communicationservices/").tags.team).toBe("b");
      expect(find("/senderusernames/").properties.displayName).toBe("Contoso Alerts");
      expect(find("/domains/mail.example.com").properties.userEngagementTracking).toBe("Enabled");

      yield* stack.destroy();
      expect([...arm.resources.keys()]).toEqual([]);
    }),
  { timeout: 120_000 },
);
