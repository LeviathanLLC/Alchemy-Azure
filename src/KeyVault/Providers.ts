import * as Layer from "effect/Layer";
import { Certificate, CertificateProvider } from "./Certificate.ts";
import { Key, KeyProvider } from "./Key.ts";
import { Secret, SecretProvider } from "./Secret.ts";
import { Vault, VaultProvider } from "./Vault.ts";

/** Resource classes of this service. */
export const resources = [Vault, Secret, Key, Certificate] as const;

/** Provider layers of this service. */
export const layers = () => Layer.mergeAll(VaultProvider(), SecretProvider(), KeyProvider(), CertificateProvider());
