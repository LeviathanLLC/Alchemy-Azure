import { RestError } from "@azure/core-rest-pipeline";
import { describe, expect, test } from "bun:test";
import { isNotFound, normalizeLocation, tagsDiffer, toAzureError } from "../../src/Arm.ts";
import { assignmentName, fullRoleDefinitionId } from "../../src/Authorization/RoleAssignment.ts";
import { managedView } from "../../src/ContainerApps/ContainerApp.ts";
import { armDiff } from "../../src/internal/Diff.ts";
import { identityFor } from "../../src/Web/WebApp.ts";

describe("RoleAssignment naming", () => {
  test("derives a stable, valid GUID from the instance ID", () => {
    const a = assignmentName("0123456789abcdef0123456789abcdef", undefined);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(assignmentName("0123456789abcdef0123456789abcdef", undefined)).toBe(a);
    expect(assignmentName("fedcba9876543210fedcba9876543210", undefined)).not.toBe(a);
  });

  test("keeps a pinned name", () => {
    expect(assignmentName("00", "11111111-2222-4333-8444-555555555555")).toBe(
      "11111111-2222-4333-8444-555555555555",
    );
  });

  test("expands a role GUID in the scope's subscription", () => {
    const role = "ba92f5b4-2d11-453d-a403-e96b0029c9fe";
    expect(fullRoleDefinitionId(role, "/subscriptions/abc/resourceGroups/rg", "default")).toBe(
      `/subscriptions/abc/providers/Microsoft.Authorization/roleDefinitions/${role}`,
    );
    expect(fullRoleDefinitionId(role, "/providers/Microsoft.Management/managementGroups/mg", "def")).toBe(
      `/subscriptions/def/providers/Microsoft.Authorization/roleDefinitions/${role}`,
    );
    const full = `/subscriptions/x/providers/Microsoft.Authorization/roleDefinitions/${role}`;
    expect(fullRoleDefinitionId(full, "/subscriptions/abc", "def")).toBe(full);
  });
});

describe("armDiff", () => {
  const output = { name: "acct", resourceGroup: "rg", location: "eastus" };

  test("no output means create, not diff", () => {
    expect(armDiff<any>({ resourceGroup: "rg" }, undefined, undefined)).toBeUndefined();
  });

  test("unchanged placement is an update (undefined)", () => {
    expect(armDiff<any>({ resourceGroup: "RG", location: "East US" }, output, { resourceGroup: "rg" })).toBeUndefined();
  });

  test("a pinned rename replaces, deleting the old resource first", () => {
    expect(armDiff<any>({ name: "other", resourceGroup: "rg" }, output, { resourceGroup: "rg" })).toEqual({
      action: "replace",
      deleteFirst: true,
    });
  });

  test("moving resource group or region replaces", () => {
    expect(armDiff<any>({ resourceGroup: "rg2" }, output, { resourceGroup: "rg" })).toEqual({
      action: "replace",
      deleteFirst: false,
    });
    expect(armDiff<any>({ resourceGroup: "rg", location: "westeurope" }, output, { resourceGroup: "rg" })).toEqual({
      action: "replace",
      deleteFirst: false,
    });
  });

  test("immutable props replace", () => {
    const olds = { resourceGroup: "rg", isHnsEnabled: false };
    expect(armDiff<any>({ resourceGroup: "rg", isHnsEnabled: true }, output, olds, ["isHnsEnabled"])).toEqual({
      action: "replace",
      deleteFirst: false,
    });
    expect(armDiff<any>({ resourceGroup: "rg", isHnsEnabled: false }, output, olds, ["isHnsEnabled"])).toBeUndefined();
  });

  test("normalizes display-name locations", () => {
    expect(normalizeLocation("West Europe")).toBe("westeurope");
  });
});

describe("errors", () => {
  test("maps RestError status and ARM code", () => {
    const error = toAzureError(
      "storageAccounts.getProperties",
      new RestError("The Resource was not found", { statusCode: 404, code: "ResourceNotFound" }),
    );
    expect(error._tag).toBe("AzureError");
    expect(error.statusCode).toBe(404);
    expect(error.code).toBe("ResourceNotFound");
    expect(isNotFound(error)).toBe(true);
  });

  test("403 is never not-found", () => {
    const error = toAzureError("x", new RestError("denied", { statusCode: 403, code: "AuthorizationFailed" }));
    expect(isNotFound(error)).toBe(false);
  });
});

describe("tags", () => {
  test("Azure-managed hidden-* tags are ignored unless desired", () => {
    expect(tagsDiffer({ a: "1", "hidden-link:/x": "Resource" }, { a: "1" })).toBe(false);
    expect(tagsDiffer({ a: "1" }, { a: "2" })).toBe(true);
    expect(tagsDiffer({ a: "1", b: "2" }, { a: "1" })).toBe(true);
  });
});

describe("Container App sync", () => {
  const body = {
    location: "eastus",
    environmentId: "/subscriptions/s/resourceGroups/rg/providers/Microsoft.App/managedEnvironments/env",
    workloadProfileName: "Consumption",
    identity: identityFor({ userAssigned: ["/subscriptions/s/x/id"] }),
    configuration: {
      ingress: { external: true, targetPort: 80, transport: "auto" as const, allowInsecure: false },
      secrets: [{ name: "token", value: "secret" }],
    },
    template: {
      containers: [{ name: "main", image: "nginx:1", env: [{ name: "A", value: "1" }], resources: { cpu: 0.5, memory: "1Gi" } }],
      scale: { minReplicas: 0, maxReplicas: 10 },
    },
    tags: { a: "1" },
  };

  test("an observed app equal to the desired body is in sync despite ARM-added fields", () => {
    const observed = {
      ...body,
      id: "/subscriptions/s/resourceGroups/rg/providers/Microsoft.App/containerApps/api",
      latestRevisionName: "api--abc",
      environmentId: body.environmentId.toUpperCase(),
      identity: { ...body.identity, principalId: "p", userAssignedIdentities: { "/SUBSCRIPTIONS/S/X/ID": {} } },
      configuration: {
        ...body.configuration,
        ingress: { ...body.configuration.ingress, fqdn: "api.eastus.azurecontainerapps.io", transport: "Auto" as const },
        // ARM never returns secret values.
        secrets: [{ name: "token" }],
      },
      template: {
        ...body.template,
        containers: [{ ...body.template.containers[0]!, resources: { cpu: 0.5, memory: "1.0Gi" } }],
      },
    };
    expect(managedView(observed as any)).toBe(managedView(body as any));
  });

  test("a new image is out of sync", () => {
    const changed = {
      ...body,
      template: { ...body.template, containers: [{ ...body.template.containers[0]!, image: "nginx:2" }] },
    };
    expect(managedView(changed as any)).not.toBe(managedView(body as any));
  });
});

describe("identityFor", () => {
  test("combines system and user identities", () => {
    expect(identityFor(undefined)).toEqual({ type: "None" });
    expect(identityFor({ systemAssigned: true })).toEqual({ type: "SystemAssigned" });
    expect(identityFor({ systemAssigned: true, userAssigned: ["id"] })).toEqual({
      type: "SystemAssigned, UserAssigned",
      userAssignedIdentities: { id: {} },
    });
  });
});

import { nodeResourceGroupName } from "../../src/ContainerService/ManagedCluster.ts";

test("AKS node resource group names fit Azure's 80-character limit", () => {
  expect(nodeResourceGroupName("rg", "aks", "eastus2")).toBeUndefined();
  const group = "a".repeat(90);
  const cluster = "b".repeat(63);
  const name = nodeResourceGroupName(group, cluster, "eastus2")!;
  expect(name.length).toBeLessThanOrEqual(80);
  expect(name).toStartWith("MC_");
  expect(nodeResourceGroupName(group, cluster, "eastus2")).toBe(name);
  expect(nodeResourceGroupName(group, cluster, "westus2")).not.toBe(name);
});

import { observedSkuName } from "../../src/Sql/Database.ts";

test("Azure SQL SKUs compare in the form Azure reports them", () => {
  expect(observedSkuName({ name: "GP_S_Gen5", family: "Gen5", capacity: 1 })).toBe("GP_S_Gen5_1");
  expect(observedSkuName({ name: "GP_S_Gen5_1", family: "Gen5", capacity: 1 })).toBe("GP_S_Gen5_1");
  expect(observedSkuName({ name: "Standard", capacity: 10 })).toBe("Standard");
  expect(observedSkuName({ name: "Basic" })).toBe("Basic");
});
