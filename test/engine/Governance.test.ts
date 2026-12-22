/**
 * Management locks, custom roles, policy definitions and assignments through
 * the real Alchemy engine against the in-memory fake ARM.
 */
import * as Test from "@alchemy.run/test/Bun";
import { afterAll, expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Azure from "../../src/index.ts";
import { startFakeArm } from "../support/FakeArm.ts";

const enrichGovernance = (path: string, body: any) => {
    if (/\/policyassignments\/[^/]+$/i.test(path) && body.identity?.type === "SystemAssigned") {
      body.identity.principalId ??= crypto.randomUUID();
      body.identity.tenantId ??= "00000000-0000-4000-8000-000000000002";
    }
    // Azure adds bookkeeping to policy metadata.
    if (/\/policy(assignments|definitions)\/[^/]+$/i.test(path)) {
      body.properties.metadata = { ...body.properties.metadata, createdBy: "someone", createdOn: "2026-01-01T00:00:00Z" };
    }
};

const arm = startFakeArm({
  enrich: enrichGovernance,
  handle: ({ method, path, body }, resources) => {
    if (method !== "PUT" || !created.test(path)) return undefined;
    const segments = path.split("/").filter(Boolean);
    const stored = {
      ...body,
      id: path,
      name: segments.at(-1),
      type: `Microsoft.Authorization/${segments.at(-2)}`,
      properties: { ...body.properties },
    };
    enrichGovernance(path, stored);
    resources.set(path.toLowerCase(), stored);
    return Response.json(stored, { status: 201 });
  },
});
afterAll(() => arm.stop());

// Azure answers PUTs of role definitions and policy definitions/assignments with 201, which their SDKs require.
const created = /\/providers\/microsoft\.authorization\/(roledefinitions|policydefinitions|policyassignments)\/[^/]+$/i;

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

const ALLOWED_LOCATIONS = "/providers/Microsoft.Authorization/policyDefinitions/e56962a6-4747-49cd-b67b-bf8b01975c4c";

const program = (o: { notes: string; description: string; locations: string[]; enforce: "Default" | "DoNotEnforce"; title: string }) =>
  Effect.gen(function* () {
    const group = yield* Azure.Resources.ResourceGroup("rg");
    const resourceGroup = group.resourceGroupName;
    const account = yield* Azure.Storage.StorageAccount("data", { resourceGroup });
    const identity = yield* Azure.ManagedIdentity.UserAssignedIdentity("app", { resourceGroup });

    const lock = yield* Azure.Governance.ManagementLock("keep", {
      scope: group.resourceGroupId,
      notes: o.notes,
      dependsOn: [account.storageAccountId, identity.principalId],
    });

    const role = yield* Azure.Authorization.RoleDefinition("reader", {
      assignableScopes: [group.resourceGroupId],
      description: o.description,
      actions: ["Microsoft.Storage/storageAccounts/read"],
      dataActions: ["Microsoft.Storage/storageAccounts/blobServices/containers/blobs/read"],
    });
    yield* Azure.Authorization.RoleAssignment("app-reader", {
      scope: group.resourceGroupId,
      roleDefinitionId: role.roleDefinitionId,
      principalId: identity.principalId,
      principalType: "ServicePrincipal",
    });

    const requireTag = yield* Azure.Governance.PolicyDefinition("require-tag", {
      displayName: o.title,
      mode: "Indexed",
      parameters: { tagName: { type: "String", metadata: { displayName: "Tag name" } } },
      policyRule: {
        if: { field: "[concat('tags[', parameters('tagName'), ']')]", exists: "false" },
        then: { effect: "audit" },
      },
      metadata: { category: "Tags" },
    });
    const tagAssignment = yield* Azure.Governance.PolicyAssignment("require-team", {
      scope: group.resourceGroupId,
      policyDefinitionId: requireTag.policyDefinitionId,
      parameters: { tagName: "team" },
      systemAssignedIdentity: true,
    });
    const locations = yield* Azure.Governance.PolicyAssignment("locations", {
      scope: group.resourceGroupId,
      policyDefinitionId: ALLOWED_LOCATIONS,
      displayName: "Allowed locations",
      parameters: { listOfAllowedLocations: o.locations },
      enforcementMode: o.enforce,
      nonComplianceMessages: [{ message: "Wrong region." }],
    });
    return {
      lockId: lock.lockId,
      roleId: role.roleDefinitionId,
      roleName: role.roleName,
      definitionId: requireTag.policyDefinitionId,
      tagPrincipal: tagAssignment.principalId,
      tagLocation: tagAssignment.location,
      locationsId: locations.policyAssignmentId,
    };
  });

test.provider(
  "locks, custom roles and policy",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const v1 = { notes: "keep", description: "Reads blobs", locations: ["eastus"], enforce: "Default" as const, title: "Require a tag" };
      const out = yield* stack.deploy(program(v1));
      expect(out.lockId).toMatch(/\/resourceGroups\/[^/]+\/providers\/Microsoft\.Authorization\/locks\/[^/]+$/i);
      expect(out.roleId).toMatch(/\/roleDefinitions\/[0-9a-f-]{36}$/);
      expect(out.roleName).toContain("reader");
      expect(out.definitionId).toMatch(/^\/subscriptions\/[^/]+\/providers\/Microsoft\.Authorization\/policyDefinitions\/[^/]+$/i);
      expect(out.tagPrincipal).toMatch(/^[0-9a-f-]{36}$/);
      expect(out.tagLocation).toBe("eastus");
      const assignment = [...arm.resources.entries()].find(([k]) => k.endsWith("/roleassignments/" + k.split("/").at(-1)) && k.includes("/roleassignments/"))?.[1];
      expect(assignment.properties.roleDefinitionId).toBe(out.roleId);

      let mark = arm.writes.length;
      yield* stack.deploy(program(v1), { force: true });
      expect(arm.writes.slice(mark)).toEqual([]);

      mark = arm.writes.length;
      const v2 = { notes: "keep it", description: "Reads blobs only", locations: ["eastus", "westus"], enforce: "DoNotEnforce" as const, title: "Require a tag (v2)" };
      const updated = yield* stack.deploy(program(v2));
      const writes = arm.writes.slice(mark);
      expect(writes.filter((w) => w.startsWith("DELETE"))).toEqual([]);
      expect(updated.tagPrincipal).toBe(out.tagPrincipal);
      expect(updated.roleName).toBe(out.roleName);
      const find = (fragment: string) => [...arm.resources.entries()].find(([k]) => k.includes(fragment))?.[1];
      expect(find("/locks/").properties.notes).toBe("keep it");
      expect(find("/roledefinitions/").properties.description).toBe("Reads blobs only");
      const locationsAssignment = [...arm.resources.entries()].find(([k]) => k === out.locationsId.toLowerCase())?.[1];
      expect(locationsAssignment.properties.parameters.listOfAllowedLocations.value).toEqual(["eastus", "westus"]);
      expect(locationsAssignment.properties.enforcementMode).toBe("DoNotEnforce");

      mark = arm.writes.length;
      yield* stack.deploy(program(v2), { force: true });
      expect(arm.writes.slice(mark)).toEqual([]);

      // The lock is removed before the resources it covers.
      mark = arm.writes.length;
      yield* stack.destroy();
      const deletes = arm.writes.slice(mark);
      const lockAt = deletes.findIndex((w) => /\/locks\//i.test(w));
      const accountAt = deletes.findIndex((w) => /\/storageAccounts\//i.test(w));
      expect(lockAt).toBeGreaterThanOrEqual(0);
      expect(lockAt).toBeLessThan(accountAt);
      expect([...arm.resources.keys()]).toEqual([]);
    }),
  { timeout: 120_000 },
);
