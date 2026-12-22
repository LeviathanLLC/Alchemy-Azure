/**
 * Live: a custom role assigned to a managed identity, a custom policy
 * definition and two policy assignments (one with a remediation identity),
 * and a CanNotDelete lock on the test resource group that is removed first
 * on destroy. Everything is scoped to the test group, except the custom
 * policy definition, which lives in the subscription and is deleted on
 * destroy. Costs nothing.
 *
 *   AZURE_TOKEN_CREDENTIALS=AzureCliCredential ALCHEMY_AZURE_LIVE=1 \
 *   AZURE_SUBSCRIPTION_ID=... AZURE_LOCATION=eastus2 \
 *   bun test test/live/Governance.test.ts --timeout 3600000
 */
import { expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Azure from "../../src/index.ts";
import { enabled, lifecycle, location, test } from "../support/Live.ts";

const ALLOWED_LOCATIONS = "/providers/Microsoft.Authorization/policyDefinitions/e56962a6-4747-49cd-b67b-bf8b01975c4c";

test.provider.skipIf(!enabled)("governance: lock, custom role, policy definition and assignments", (stack) =>
  lifecycle(
    stack,
    Effect.gen(function* () {
      const group = yield* Azure.Resources.ResourceGroup("rg");
      const resourceGroup = group.resourceGroupName;
      const account = yield* Azure.Storage.StorageAccount("data", { resourceGroup });
      const identity = yield* Azure.ManagedIdentity.UserAssignedIdentity("app", { resourceGroup });

      const role = yield* Azure.Authorization.RoleDefinition("blob-reader", {
        assignableScopes: [group.resourceGroupId],
        description: "Reads blobs in the test group",
        actions: ["Microsoft.Storage/storageAccounts/blobServices/containers/read"],
        dataActions: ["Microsoft.Storage/storageAccounts/blobServices/containers/blobs/read"],
      });
      const grant = yield* Azure.Authorization.RoleAssignment("app-reads-blobs", {
        scope: account.storageAccountId,
        roleDefinitionId: role.roleDefinitionId,
        principalId: identity.principalId,
        principalType: "ServicePrincipal",
      });

      const requireTag = yield* Azure.Governance.PolicyDefinition("require-tag", {
        displayName: "Audit resources without a tag (alchemy test)",
        mode: "Indexed",
        parameters: { tagName: { type: "String", metadata: { displayName: "Tag name" } } },
        policyRule: {
          if: { field: "[concat('tags[', parameters('tagName'), ']')]", exists: "false" },
          then: { effect: "audit" },
        },
        metadata: { category: "Tags" },
      });
      const audit = yield* Azure.Governance.PolicyAssignment("audit-team-tag", {
        scope: group.resourceGroupId,
        policyDefinitionId: requireTag.policyDefinitionId,
        parameters: { tagName: "team" },
        systemAssignedIdentity: true,
      });
      const locations = yield* Azure.Governance.PolicyAssignment("allowed-locations", {
        scope: group.resourceGroupId,
        policyDefinitionId: ALLOWED_LOCATIONS,
        displayName: "Allowed locations (alchemy test)",
        parameters: { listOfAllowedLocations: [location] },
        nonComplianceMessages: [{ message: `Deploy to ${location} only.` }],
      });

      // Declared over everything in the group, so destroy removes it first.
      const lock = yield* Azure.Governance.ManagementLock("keep", {
        scope: group.resourceGroupId,
        notes: "alchemy live test",
        dependsOn: [account.storageAccountId, identity.principalId, grant.roleAssignmentId, role.roleDefinitionId, audit.policyAssignmentId, locations.policyAssignmentId],
      });
      return {
        resourceGroup,
        lockId: lock.lockId,
        roleId: role.roleDefinitionId,
        definitionId: requireTag.policyDefinitionId,
        auditPrincipal: audit.principalId,
      };
    }),
    (out) => {
      expect(out.lockId).toMatch(/\/locks\/[^/]+$/i);
      expect(out.roleId).toMatch(/\/roleDefinitions\/[0-9a-f-]{36}$/i);
      expect(out.definitionId).toMatch(/\/policyDefinitions\/[^/]+$/i);
      expect(out.auditPrincipal).toMatch(/^[0-9a-f-]{36}$/);
    },
  ),
);
