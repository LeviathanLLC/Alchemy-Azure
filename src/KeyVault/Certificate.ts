import type { CertificatePolicy, KeyVaultCertificateWithPolicy } from "@azure/keyvault-certificates";
import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { desiredTags, isOwned, physicalName, sameName, userTags } from "../Arm.ts";
import type { Providers } from "../Providers.ts";
import { listNone } from "../internal/List.ts";
import {
  certificateClient,
  dataPlane,
  dataPlaneOrUndefined,
  ignoreNotFoundData,
  objectUri,
  retryConflict,
  sameTags,
  vaultUriOf,
} from "./DataPlane.ts";

export interface CertificateRenewal {
  /** What happens near expiry. @default "AutoRenew" */
  action?: "AutoRenew" | "EmailContacts";
  /** Act this many days before expiry. */
  daysBeforeExpiry?: number;
  /** Act at this percentage of the lifetime (1-99). */
  lifetimePercentage?: number;
}

export interface CertificateProps {
  /** ARM ID of the vault (`vault.vaultId`). Changing it replaces the certificate. */
  vaultId: string;
  /** Certificate name: 1-127 letters, digits and `-`. Generated when omitted. Changing it replaces the certificate. */
  name?: string;
  /** X.500 subject, e.g. `"CN=api.contoso.com"`. A change issues a new version. */
  subject: string;
  /** DNS subject alternative names. A change issues a new version. */
  dnsNames?: string[];
  /**
   * `"Self"` for a self-signed certificate, or the name of an issuer
   * configured on the vault (DigiCert, GlobalSign). Manual CSR merging
   * (`"Unknown"`) is not supported. A change issues a new version.
   * @default "Self"
   */
  issuerName?: string;
  /** Validity in months. A change issues a new version. @default 12 */
  validityInMonths?: number;
  /** Key type. A change issues a new version. @default "RSA" */
  keyType?: "RSA" | "EC" | "RSA-HSM" | "EC-HSM";
  /** RSA key size in bits. @default 2048 */
  keySize?: 2048 | 3072 | 4096;
  /** Elliptic curve for EC keys. @default "P-256" */
  curve?: "P-256" | "P-384" | "P-521" | "P-256K";
  /** Reuse the key on renewal. @default false */
  reuseKey?: boolean;
  /** Whether the private key can be exported (needed by App Service). @default true */
  exportable?: boolean;
  /** Format of the backing secret. @default "application/x-pkcs12" */
  contentType?: "application/x-pkcs12" | "application/x-pem-file";
  /** Renewal near expiry. Omitted: Key Vault's default (auto-renew at 80% of the lifetime). */
  renewal?: CertificateRenewal;
  /** Whether the certificate can be used. @default true */
  enabled?: boolean;
  /** User tags. */
  tags?: Record<string, string>;
  /** Purge the certificate after deleting it instead of keeping it recoverable. @default false */
  purgeOnDelete?: boolean;
}

export interface CertificateAttributes {
  /** Name of the certificate. */
  name: string;
  /** Name of the certificate (alias of `name`). */
  certificateName: string;
  /** ARM ID of the vault. */
  vaultId: string;
  /** Data-plane URI of the vault. */
  vaultUri: string;
  /** Versionless certificate URI. */
  certificateUri: string;
  /** URI of the current version. */
  versionedCertificateUri: string;
  /** Current version. */
  version: string;
  /**
   * Versionless URI of the backing secret (certificate and private key): App
   * Service, Application Gateway and Front Door read certificates through it.
   */
  secretUri: string;
  /** SHA-1 thumbprint of the current version, upper-case hex. */
  thumbprint: string;
  /** ARM ID of the certificate: use it as a role-assignment scope. */
  certificateResourceId: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface Certificate extends Resource<
  "Azure.KeyVault.Certificate",
  CertificateProps,
  CertificateAttributes,
  never,
  Providers
> {}

/**
 * A Key Vault certificate, self-signed or issued by an issuer configured on
 * the vault. Lives in the vault's data plane: the deploying identity needs
 * data-plane access to the vault, e.g. `grantDeployerAccess: true` on the
 * vault. Changing what the certificate says (subject, names, key, validity,
 * issuer) issues a new version under the same name.
 *
 * ### Creating a Certificate
 * **Example:** Self-signed certificate for internal TLS, renewed 30 days before expiry
 * ```typescript
 * const cert = yield* Azure.KeyVault.Certificate("internal-tls", {
 *   vaultId: vault.vaultId,
 *   subject: "CN=api.internal.contoso.com",
 *   dnsNames: ["api.internal.contoso.com"],
 *   renewal: { daysBeforeExpiry: 30 },
 * });
 * ```
 *
 * @resource
 */
export const Certificate = Resource<Certificate>("Azure.KeyVault.Certificate");

const certificateName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 127 });

const hex = (bytes: Uint8Array | undefined) => Buffer.from(bytes ?? []).toString("hex").toUpperCase();

const toAttrs = (
  vaultId: string,
  vaultUri: string,
  name: string,
  cert: KeyVaultCertificateWithPolicy,
): CertificateAttributes => ({
  name,
  certificateName: name,
  vaultId,
  vaultUri,
  certificateUri: objectUri(vaultUri, "certificates", name),
  versionedCertificateUri: cert.id ?? `${objectUri(vaultUri, "certificates", name)}/${cert.properties.version}`,
  version: cert.properties.version ?? "",
  secretUri: objectUri(vaultUri, "secrets", name),
  thumbprint: hex(cert.properties.x509Thumbprint),
  certificateResourceId: `${vaultId}/certificates/${name}`,
  tags: userTags(cert.properties.tags),
});

const getCertificate = (vaultUri: string, name: string) =>
  Effect.flatMap(certificateClient(vaultUri), (client) =>
    dataPlaneOrUndefined("certificates.get", () => client.getCertificate(name)),
  );

const isEc = (type: string) => type.startsWith("EC");

const desiredPolicy = (news: CertificateProps): CertificatePolicy => {
  const keyType = news.keyType ?? "RSA";
  return {
    issuerName: news.issuerName ?? "Self",
    subject: news.subject,
    ...(news.dnsNames?.length ? { subjectAlternativeNames: { dnsNames: news.dnsNames } } : {}),
    validityInMonths: news.validityInMonths ?? 12,
    keyType,
    ...(isEc(keyType) ? { keyCurveName: news.curve ?? "P-256" } : { keySize: news.keySize ?? 2048 }),
    reuseKey: news.reuseKey ?? false,
    exportable: news.exportable ?? true,
    contentType: news.contentType ?? "application/x-pkcs12",
    ...(news.renewal
      ? {
          lifetimeActions: [
            {
              action: news.renewal.action ?? "AutoRenew",
              ...(news.renewal.daysBeforeExpiry !== undefined
                ? { daysBeforeExpiry: news.renewal.daysBeforeExpiry }
                : { lifetimePercentage: news.renewal.lifetimePercentage ?? 80 }),
            },
          ],
        }
      : {}),
  } as CertificatePolicy;
};

/** What the certificate itself says: a change needs a new version. */
const issuanceView = (p: Partial<CertificatePolicy> | undefined) => {
  const keyType = String(p?.keyType ?? "");
  return {
    issuer: String(p?.issuerName ?? "").toLowerCase(),
    subject: String(p?.subject ?? "").replace(/\s*,\s*/g, ",").toLowerCase(),
    dnsNames: [...(p?.subjectAlternativeNames?.dnsNames ?? [])].map((n) => n.toLowerCase()).sort(),
    validity: p?.validityInMonths,
    keyType,
    key: isEc(keyType) ? p?.keyCurveName : p?.keySize,
    reuseKey: p?.reuseKey ?? false,
    exportable: p?.exportable ?? false,
    contentType: p?.contentType,
  };
};

const renewalView = (p: Partial<CertificatePolicy> | undefined) =>
  (p?.lifetimeActions ?? []).map((a) => `${a.action}:${a.daysBeforeExpiry ?? ""}:${a.lifetimePercentage ?? ""}`).sort();

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export const CertificateProvider = () =>
  Provider.succeed(Certificate, {
    stables: ["name", "certificateName", "vaultId", "vaultUri", "certificateUri", "secretUri", "certificateResourceId"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      for (const [key, current] of [
        ["name", output.name],
        ["vaultId", output.vaultId],
      ] as const) {
        if (n[key] === undefined || !isResolved(n[key])) continue;
        if (typeof n[key] !== "string" || !sameName(n[key] as string, current)) return { action: "replace" } as const;
      }
      return undefined;
    }),

    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const vaultId = output?.vaultId ?? olds.vaultId;
      const vaultUri = output?.vaultUri ?? (yield* vaultUriOf(vaultId));
      const name = output?.name ?? (yield* certificateName(id, olds.name));
      const observed = yield* getCertificate(vaultUri, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(vaultId, vaultUri, name, observed);
      return (yield* isOwned(id, observed.properties.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const { vaultId } = news;
      const vaultUri = output?.vaultUri ?? (yield* vaultUriOf(vaultId));
      const name = news.name ?? output?.name ?? (yield* certificateName(id, undefined));
      const client = yield* certificateClient(vaultUri);
      const tags = yield* desiredTags(id, news.tags);
      const enabled = news.enabled ?? true;
      const policy = desiredPolicy(news);

      let observed = yield* getCertificate(vaultUri, name);
      if (observed === undefined) {
        const deleted = yield* dataPlaneOrUndefined("certificates.getDeleted", () => client.getDeletedCertificate(name));
        if (deleted !== undefined) {
          yield* dataPlane("certificates.recover", async () =>
            (await client.beginRecoverDeletedCertificate(name)).pollUntilDone(),
          );
          observed = yield* getCertificate(vaultUri, name);
        }
      }

      if (observed === undefined || !same(issuanceView(observed.policy), issuanceView(policy))) {
        observed = yield* dataPlane("certificates.create", async () =>
          (await client.beginCreateCertificate(name, policy, { enabled, tags })).pollUntilDone(),
        ).pipe(retryConflict);
        return toAttrs(vaultId, vaultUri, name, observed);
      }

      if (news.renewal !== undefined && !same(renewalView(observed.policy), renewalView(policy))) {
        const updated = yield* dataPlane("certificates.updatePolicy", () => client.updateCertificatePolicy(name, policy));
        observed = { ...observed, policy: updated };
      }
      const current = observed.properties;
      if ((current.enabled ?? true) !== enabled || !sameTags(current.tags, tags)) {
        const updated = yield* dataPlane("certificates.updateProperties", () =>
          client.updateCertificateProperties(name, current.version ?? "", { enabled, tags }),
        );
        observed = { ...observed, ...updated, policy: observed.policy };
      }
      return toAttrs(vaultId, vaultUri, name, observed);
    }),

    delete: Effect.fn(function* ({ olds, output }) {
      const client = yield* certificateClient(output.vaultUri);
      yield* ignoreNotFoundData(
        dataPlane("certificates.delete", async () => (await client.beginDeleteCertificate(output.name)).pollUntilDone()),
      );
      if (olds?.purgeOnDelete) {
        yield* ignoreNotFoundData(
          dataPlane("certificates.purge", () => client.purgeDeletedCertificate(output.name)).pipe(retryConflict),
        );
      }
    }),
  });
