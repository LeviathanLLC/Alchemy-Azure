/**
 * Live: a Key Vault with the deployer's data-plane access granted by the
 * vault itself, and a secret, an RSA key with a rotation policy and a
 * self-signed certificate. Costs fractions of a cent (per-operation pricing);
 * everything is purged on destroy.
 *
 *   AZURE_TOKEN_CREDENTIALS=AzureCliCredential ALCHEMY_AZURE_LIVE=1 \
 *   AZURE_SUBSCRIPTION_ID=... AZURE_LOCATION=eastus2 \
 *   bun test test/live/KeyVault.test.ts --timeout 3600000
 */
import { expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { randomBytes } from "node:crypto";
import * as Azure from "../../src/index.ts";
import { enabled, lifecycle, test } from "../support/Live.ts";

// Generated once: a new value on each deploy would (correctly) write a new version.
const value = randomBytes(18).toString("base64url");

test.provider.skipIf(!enabled)("keyvault: secret, key and certificate with deployer access", (stack) =>
  lifecycle(
    stack,
    Effect.gen(function* () {
      const group = yield* Azure.Resources.ResourceGroup("rg");
      const vault = yield* Azure.KeyVault.Vault("kv", {
        resourceGroup: group.resourceGroupName,
        grantDeployerAccess: true,
        softDeleteRetentionInDays: 7,
        purgeOnDelete: true,
      });
      const secret = yield* Azure.KeyVault.Secret("db-password", {
        vaultId: vault.vaultId,
        value: Redacted.make(value),
        contentType: "text/plain",
        tags: { app: "orders" },
        purgeOnDelete: true,
      });
      const key = yield* Azure.KeyVault.Key("cmk", {
        vaultId: vault.vaultId,
        keySize: 3072,
        rotationPolicy: { expiresIn: "P1Y", rotateAfter: "P90D" },
        purgeOnDelete: true,
      });
      const ec = yield* Azure.KeyVault.Key("signing", {
        vaultId: vault.vaultId,
        keyType: "EC",
        curve: "P-384",
        keyOps: ["sign", "verify"],
        purgeOnDelete: true,
      });
      const cert = yield* Azure.KeyVault.Certificate("tls", {
        vaultId: vault.vaultId,
        subject: "CN=api.internal.example",
        dnsNames: ["api.internal.example", "www.internal.example"],
        renewal: { daysBeforeExpiry: 30 },
        purgeOnDelete: true,
      });
      return {
        resourceGroup: group.resourceGroupName,
        deployer: vault.deployerPrincipalId,
        secretUri: secret.secretUri,
        keyType: key.keyType,
        ecType: ec.keyType,
        thumbprint: cert.thumbprint,
        certSecretUri: cert.secretUri,
      };
    }),
    (out) => {
      expect(out.deployer).toMatch(/^[0-9a-f-]{36}$/);
      expect(out.secretUri).toMatch(/^https:\/\/[^.]+\.vault\.azure\.net\/secrets\/[^/]+$/);
      expect(out.keyType).toBe("RSA");
      expect(out.ecType).toBe("EC");
      expect(out.thumbprint).toMatch(/^[0-9A-F]{40}$/);
      expect(out.certSecretUri).toMatch(/\/secrets\/[^/]+$/);
    },
  ),
);
