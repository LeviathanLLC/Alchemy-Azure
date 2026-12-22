/**
 * IDs of common Azure built-in roles. They are the same in every tenant.
 * Pass one as `roleDefinitionId` to `Azure.Authorization.RoleAssignment`.
 *
 * @see https://learn.microsoft.com/azure/role-based-access-control/built-in-roles
 */
export const BuiltInRole = {
  // General
  Owner: "8e3af657-a8ff-443c-a75c-2fe8c4bcb635",
  Contributor: "b24988ac-6180-42a0-ab88-20f7382dd24c",
  Reader: "acdd72a7-3385-48ef-bd42-f606fba81ae7",
  UserAccessAdministrator: "18d7d88d-d35e-4fb5-a5c3-7773c20a72d9",
  // Storage
  StorageBlobDataOwner: "b7e6dc6d-f1e8-4753-8033-0f276bb0955b",
  StorageBlobDataContributor: "ba92f5b4-2d11-453d-a403-e96b0029c9fe",
  StorageBlobDataReader: "2a2b9908-6ea1-4ae2-8e65-a410df84e7d1",
  StorageQueueDataContributor: "974c5e8b-45b9-4653-ba55-5f855dd0fb88",
  StorageQueueDataReader: "19e7f393-937e-4f77-808e-94535e297925",
  StorageTableDataContributor: "0a9a7e1f-b9d0-4cc4-a60d-0319b160aaa3",
  // Key Vault (RBAC authorization)
  KeyVaultAdministrator: "00482a5a-887f-4fb3-b363-3b7fe8e74483",
  KeyVaultSecretsOfficer: "b86a8fe4-44ce-4948-aee5-eccb2c155cd7",
  KeyVaultSecretsUser: "4633458b-17de-408a-b874-0445c86b69e6",
  KeyVaultCryptoUser: "12338af0-0e69-4776-bea7-57ae8d297424",
  KeyVaultCryptoOfficer: "14b46e9e-c2b7-41b4-b07b-48a6ebf60603",
  KeyVaultCertificatesOfficer: "a4417e6f-fecd-4de8-b567-7b0420556985",
  // App Configuration
  AppConfigurationDataReader: "516239f1-63e1-4d78-a4de-a74fb236a071",
  AppConfigurationDataOwner: "5ae67dd6-50cb-40e7-96ff-dc2bfa4b606b",
  // Event Grid
  EventGridDataSender: "d5a91429-5739-47e2-a06b-3470a27159e7",
  // Service Bus
  AzureServiceBusDataOwner: "090c5cfd-751d-490a-894a-3ce6f1109419",
  AzureServiceBusDataSender: "69a216fc-b8fb-44d8-bc22-1f3c2cd27a39",
  AzureServiceBusDataReceiver: "4f6d3b9b-027b-4f4c-9142-0e5a2a2247e0",
  // Containers
  AcrPull: "7f951dda-4ed3-4680-a7ca-43fe172d538d",
  AzureKubernetesServiceClusterUser: "4abbcc35-e782-43d8-92c5-2d3f1bd2253f",
  AzureKubernetesServiceRbacClusterAdmin: "b1ff04bb-8a4e-4dc4-8eb5-8693973ce19b",
  AcrPush: "8311e382-0749-4cb8-b61a-304f252e45ec",
  // Azure AI services / Azure OpenAI
  CognitiveServicesUser: "a97b65f3-24c7-4388-baec-2e87135dc908",
  CognitiveServicesOpenAIUser: "5e0bd9bd-7b93-4f28-af87-19fc36ad61bd",
  CognitiveServicesOpenAIContributor: "a001fd3d-188f-4b5d-821b-7da978bf7442",
  // Monitoring
  MonitoringMetricsPublisher: "3913510d-42f4-4e42-8a64-420c390055eb",
  AzureKubernetesServiceRbacAdmin: "3498e952-d568-435e-9b2c-8d77e338d7f7",
  AzureKubernetesServiceRbacReader: "7f6c6a51-bcf8-42ba-9220-52d62157d7db",
  AzureKubernetesServiceRbacWriter: "a7ffa36f-339b-4b5c-8bdf-e2c188b2c0eb",
  AzureKubernetesServiceClusterAdmin: "0ab0b1a8-8aac-4efd-b8c2-3ee1fb270be8",
  AzureKubernetesServiceContributor: "ed7f3fbd-7b88-4dd4-9017-9adb7ce333f8",
  AzureKubernetesServiceClusterMonitoringUser: "1afdec4b-e479-420e-99e7-f82237c7c5e6",
  AzureKubernetesFleetManagerRbacAdmin: "434fb43a-c01c-447e-9f67-c3ad923cfaba",
  AzureKubernetesFleetManagerRbacClusterAdmin: "18ab4d3d-a1bf-4477-8ad9-8359bc988f69",
  AzureKubernetesFleetManagerRbacReader: "30b27cfc-9c84-438e-b0ce-70e35255df80",
  AzureKubernetesFleetManagerRbacWriter: "5af6afb3-c06c-4fa4-8848-71a8aee05683",
  AzureKubernetesFleetManagerContributor: "63bb64ad-9799-4770-b5c3-24ed299a07bf",
  ManagedIdentityOperator: "f1a07417-d97a-45cb-824c-7a7467783830",
  NetworkContributor: "4d97b98b-1d4f-4787-a291-c67834d212e7",
  DnsZoneContributor: "befefa01-2a29-4197-83a8-272ff33ce314",
  PrivateDnsZoneContributor: "b12aa53e-6015-4669-85d0-8515ebb3ae7f",
  DiskSnapshotContributor: "7efff54f-a5b4-42b5-a1c5-5411624893ce",
  DiskBackupReader: "3e5e47e6-65f7-47ef-90b5-e5dd4d455f24",
  StorageAccountBackupContributor: "e5e2a7ff-d759-4cd2-bb51-3152d37e2eb1",
  MonitoringDataReader: "b0d8363b-8ddd-447d-831f-62ca05bff136",
  GrafanaAdmin: "22926164-76b3-42b3-bc55-97df8dab3e41",
  GrafanaEditor: "a79a5197-3a5c-4973-a920-486035ffd60f",
  GrafanaViewer: "60921a7e-fef1-4a43-9b16-a26c52ad4769",
} as const;

export type BuiltInRole = (typeof BuiltInRole)[keyof typeof BuiltInRole];
