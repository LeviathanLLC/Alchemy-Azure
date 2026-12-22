/**
 * Built-in roles a Backup vault's identity needs on what it protects, for
 * `Azure.Authorization.RoleAssignment`'s `roleDefinitionId`.
 */
export const BackupRole = {
  /** On a storage account, for blob backup. */
  StorageAccountBackupContributor: "e5e2a7ff-d759-4cd2-bb51-3152d37e2eb1",
  /** On a managed disk, for disk backup. */
  DiskBackupReader: "3e5e47e6-65f7-47ef-90b5-e5dd4d455f24",
  /** On the snapshot resource group, for disk backup. */
  DiskSnapshotContributor: "7efff54f-a5b4-42b5-a1c5-5411624893ce",
  /** Manage backups in a vault (not for the vault's own identity). */
  BackupContributor: "5e467623-bb1f-42f4-a55d-6e525e11384b",
} as const;
