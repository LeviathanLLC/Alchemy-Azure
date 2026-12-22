import * as Layer from "effect/Layer";
import { BackupInstance, BackupInstanceProvider } from "./BackupInstance.ts";
import { BackupPolicy, BackupPolicyProvider } from "./BackupPolicy.ts";
import { BackupVault, BackupVaultProvider } from "./BackupVault.ts";

/** Resource classes of this service. */
export const resources = [BackupVault, BackupPolicy, BackupInstance] as const;

/** Provider layers of this service. */
export const layers = () => Layer.mergeAll(BackupVaultProvider(), BackupPolicyProvider(), BackupInstanceProvider());
