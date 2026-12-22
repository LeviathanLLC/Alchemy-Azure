/**
 * Live: an email service with an Azure-managed domain, an unverified
 * customer-managed domain and a sender username, linked to a Communication
 * Services resource. Free: nothing is sent and no phone numbers are bought.
 *
 *   AZURE_TOKEN_CREDENTIALS=AzureCliCredential ALCHEMY_AZURE_LIVE=1 \
 *   AZURE_SUBSCRIPTION_ID=... AZURE_LOCATION=eastus2 \
 *   bun test test/live/Communication.test.ts --timeout 3600000
 */
import { expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { randomBytes } from "node:crypto";
import * as Azure from "../../src/index.ts";
import { enabled, lifecycle, test } from "../support/Live.ts";

// A domain nobody delegates to us: it stays unverified, which costs nothing.
const customDomain = `mail${randomBytes(4).toString("hex")}.alchemy-provider-test.com`;

test.provider.skipIf(!enabled)("communication: email service, domains, sender, communication service", (stack) =>
  lifecycle(
    stack,
    Effect.gen(function* () {
      const group = yield* Azure.Resources.ResourceGroup("rg");
      const resourceGroup = group.resourceGroupName;
      const email = yield* Azure.Communication.EmailService("email", { resourceGroup });
      const managed = yield* Azure.Communication.EmailDomain("azure-domain", { resourceGroup, emailService: email.name });
      const custom = yield* Azure.Communication.EmailDomain("custom-domain", {
        resourceGroup,
        emailService: email.name,
        domainManagement: "CustomerManaged",
        name: customDomain,
      });
      const sender = yield* Azure.Communication.SenderUsername("notifications", {
        resourceGroup,
        emailService: email.name,
        domain: managed.name,
        username: "notifications",
        displayName: "Alchemy Test",
      });
      const acs = yield* Azure.Communication.CommunicationService("acs", {
        resourceGroup,
        linkedDomains: [managed.domainId],
        tags: { purpose: "test" },
      });
      return {
        resourceGroup,
        endpoint: acs.endpoint,
        connectionString: acs.primaryConnectionString,
        managedDomain: managed.mailFromSenderDomain,
        customRecords: custom.verificationRecords,
        customStates: custom.verificationStates,
        sender: sender.username,
      };
    }),
    (out) => {
      expect(out.endpoint).toMatch(/^https:\/\/[^/]+\.communication\.azure\.com\/$/);
      expect(Redacted.value(out.connectionString)).toMatch(/^endpoint=https:\/\//);
      expect(out.managedDomain).toMatch(/\.azurecomm\.net$/);
      expect(out.customRecords.domain?.type).toBe("TXT");
      expect(out.sender).toBe("notifications");
      console.log("custom domain records", JSON.stringify(out.customRecords), JSON.stringify(out.customStates));
    },
  ),
);
