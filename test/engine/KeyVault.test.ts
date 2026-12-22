/**
 * Key Vault secrets, keys and certificates (data plane) and the vault's
 * deployer access grant, through the real Alchemy engine against the fake
 * ARM server and an in-memory Key Vault data plane.
 */
import * as Test from "@alchemy.run/test/Bun";
import { afterAll, expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Azure from "../../src/index.ts";
import { startFakeArm } from "../support/FakeArm.ts";
import { keyVaultRedirect, startFakeKeyVault } from "../support/FakeKeyVault.ts";

const kv = startFakeKeyVault();
const arm = startFakeArm({
  handle: (request) =>
    request.method === "POST" && /\/deletedvaults\/[^/]+\/purge$/i.test(request.path)
      ? new Response(null, { status: 200 })
      : kv.handle(request),
});
afterAll(() => arm.stop());

const { test } = Test.make({
  providers: Azure.providers().pipe(
    Layer.provide(
      Azure.fromCredential(arm.credential, {
        subscriptionId: arm.subscriptionId,
        resourceManagerEndpoint: arm.url,
        location: "eastus",
        additionalPolicies: [{ policy: keyVaultRedirect(arm.url), position: "perRetry" }],
      }),
    ),
  ),
});

const program = (o: { value: string; secretEnabled: boolean; keyOps?: Azure.KeyVault.KeyOperation[]; certTag: string }) =>
  Effect.gen(function* () {
    const group = yield* Azure.Resources.ResourceGroup("rg");
    const vault = yield* Azure.KeyVault.Vault("kv", {
      resourceGroup: group.resourceGroupName,
      grantDeployerAccess: true,
      purgeOnDelete: true,
    });
    const secret = yield* Azure.KeyVault.Secret("db-password", {
      vaultId: vault.vaultId,
      value: Redacted.make(o.value),
      contentType: "text/plain",
      enabled: o.secretEnabled,
      purgeOnDelete: true,
    });
    const key = yield* Azure.KeyVault.Key("cmk", {
      vaultId: vault.vaultId,
      keySize: 3072,
      keyOps: o.keyOps,
      rotationPolicy: { expiresIn: "P1Y", rotateAfter: "P90D" },
      purgeOnDelete: true,
    });
    const cert = yield* Azure.KeyVault.Certificate("tls", {
      vaultId: vault.vaultId,
      subject: "CN=api.internal.example",
      dnsNames: ["api.internal.example"],
      renewal: { daysBeforeExpiry: 30 },
      tags: { tier: o.certTag },
      purgeOnDelete: true,
    });
    return {
      vaultId: vault.vaultId,
      deployer: vault.deployerPrincipalId,
      secretUri: secret.secretUri,
      secretVersion: secret.version,
      keyUri: key.keyUri,
      keyVersion: key.version,
      keyType: key.keyType,
      certVersion: cert.version,
      thumbprint: cert.thumbprint,
      certSecretUri: cert.secretUri,
    };
  });

test.provider(
  "key vault secrets, keys and certificates",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const v1 = { value: "s3cret-1", secretEnabled: true, certTag: "a" };
      const out = yield* stack.deploy(program(v1));
      expect(out.deployer).toBe("00000000-0000-4000-8000-000000000003");
      expect(out.secretUri).toMatch(/^https:\/\/[^.]+\.vault\.azure\.net\/secrets\/[^/]+$/);
      expect(out.keyUri).toMatch(/\/keys\/[^/]+$/);
      expect(out.keyType).toBe("RSA");
      expect(out.thumbprint).toMatch(/^[0-9A-F]{40}$/);
      expect(out.certSecretUri).toMatch(/\/secrets\/[^/]+$/);
      const assignments = [...arm.resources.keys()].filter((k) => k.includes("/roleassignments/"));
      expect(assignments).toHaveLength(1);

      let mark = arm.writes.length;
      yield* stack.deploy(program(v1), { force: true });
      expect(arm.writes.slice(mark)).toEqual([]);

      // New secret value (new version, then disabled), key ops and certificate tags in place.
      mark = arm.writes.length;
      const v2 = { value: "s3cret-2", secretEnabled: false, keyOps: ["sign", "verify"] as Azure.KeyVault.KeyOperation[], certTag: "b" };
      const updated = yield* stack.deploy(program(v2));
      const writes = arm.writes.slice(mark);
      expect(writes.filter((w) => w.startsWith("DELETE"))).toEqual([]);
      expect(updated.secretUri).toBe(out.secretUri);
      expect(updated.secretVersion).not.toBe(out.secretVersion);
      expect(updated.keyVersion).toBe(out.keyVersion);
      expect(updated.certVersion).toBe(out.certVersion);
      expect(writes.some((w) => /\/certificates\/[^/]+\/[0-9a-f]{32}$/.test(w) && w.startsWith("PATCH"))).toBe(true);

      // A disabled secret can't be read back: still no writes when nothing changed.
      mark = arm.writes.length;
      yield* stack.deploy(program(v2), { force: true });
      expect(arm.writes.slice(mark)).toEqual([]);

      yield* stack.destroy();
      expect([...arm.resources.keys()]).toEqual([]);
      for (const [, items] of kv.stores) expect(items.size).toBe(0);
      for (const [, items] of kv.deleted) expect(items.size).toBe(0);
    }),
  { timeout: 120_000 },
);
