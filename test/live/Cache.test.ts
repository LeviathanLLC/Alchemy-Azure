/**
 * Live: an Azure Managed Redis cache (Balanced_B0, no replication) with an
 * Entra access policy assignment for a managed identity. Bills by the hour
 * (cents for a run). Classic Azure Cache for Redis (`Azure.Cache.Redis`,
 * `Azure.Cache.FirewallRule`) is covered offline only: Azure refuses to
 * create new classic caches ("Azure Cache for Redis is retiring").
 *
 *   AZURE_TOKEN_CREDENTIALS=AzureCliCredential ALCHEMY_AZURE_LIVE=1 \
 *   AZURE_SUBSCRIPTION_ID=... AZURE_LOCATION=eastus2 \
 *   bun test test/live/Cache.test.ts --timeout 5400000
 */
import { expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Azure from "../../src/index.ts";
import { enabled, lifecycle, test } from "../support/Live.ts";

test.provider.skipIf(!enabled)(
  "cache: managed redis with entra access",
  (stack) =>
    lifecycle(
      stack,
      Effect.gen(function* () {
        const group = yield* Azure.Resources.ResourceGroup("rg");
        const resourceGroup = group.resourceGroupName;
        const identity = yield* Azure.ManagedIdentity.UserAssignedIdentity("app", { resourceGroup });

        const managed = yield* Azure.Cache.ManagedRedis("managed", {
          resourceGroup,
          sku: "Balanced_B0",
          highAvailability: "Disabled",
          evictionPolicy: "AllKeysLRU",
        });
        const access = yield* Azure.Cache.AccessPolicyAssignment("app-access", {
          resourceGroup,
          managedRedis: managed.managedRedisName,
          principalId: identity.principalId,
        });

        return {
          resourceGroup,
          managedEndpoint: managed.endpoint,
          managedKey: managed.primaryKey,
          accessPrincipal: access.principalId,
          principalId: identity.principalId,
        };
      }),
      (out) => {
        expect(out.managedEndpoint).toMatch(/\.redis\.azure\.net:\d+$/);
        expect(Redacted.value(out.managedKey as Redacted.Redacted<string>)).toBe("");
        expect(out.accessPrincipal).toBe(out.principalId);
      },
    ),
);
