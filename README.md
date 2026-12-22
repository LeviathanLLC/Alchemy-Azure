# @leviathansoftware/alchemy-azure

```sh
bun add @leviathansoftware/alchemy-azure@beta alchemy@2.0.0-beta.88 effect@~4.2.0
# or: npm install @leviathansoftware/alchemy-azure@beta alchemy@2.0.0-beta.88 effect@~4.2.0
```

An Azure provider for [Alchemy](https://alchemy.run) v2 (`alchemy@2.0.0-beta.88`, Effect 4), built on the
official Azure SDK for TypeScript: `@azure/identity` and the `@azure/arm-*` management clients.

```ts
import * as Alchemy from "alchemy";
import * as Azure from "@leviathansoftware/alchemy-azure";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export default Alchemy.Stack(
  "MyApp",
  {
    providers: Azure.providers().pipe(Layer.provideMerge(Azure.location("westeurope"))),
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    const group = yield* Azure.Resources.ResourceGroup("app");
    const env = yield* Azure.ContainerApps.ManagedEnvironment("env", {
      resourceGroup: group.resourceGroupName,
    });
    const app = yield* Azure.ContainerApps.ContainerApp("web", {
      resourceGroup: group.resourceGroupName,
      environmentId: env.environmentId,
      containers: [{ image: "mcr.microsoft.com/k8se/quickstart:latest" }],
      ingress: { targetPort: 80 },
    });
    return { url: app.url };
  }),
);
```

See [`examples/container-app`](examples/container-app/alchemy.run.ts) for a fuller stack: a managed identity granted
blob and Key Vault access through RBAC, without keys.

## Resources

| Namespace         | Resource               | ARM type                                         | SDK package                 |
| ----------------- | ---------------------- | ------------------------------------------------ | --------------------------- |
| `Resources`       | `ResourceGroup`        | `Microsoft.Resources/resourceGroups`             | `@azure/arm-resources` 8    |
| `ManagedIdentity` | `UserAssignedIdentity` | `Microsoft.ManagedIdentity/userAssignedIdentities` | `@azure/arm-msi` 2.2      |
| `ManagedIdentity` | `FederatedIdentityCredential` | `.../userAssignedIdentities/federatedIdentityCredentials` | `@azure/arm-msi` 2.2 |
| `Network`         | `VirtualNetwork` | `Microsoft.Network/virtualNetworks` | `@azure/arm-network` 39 |
| `Network`         | `Subnet` | `.../virtualNetworks/subnets` | `@azure/arm-network` 39 |
| `Network`         | `VirtualNetworkPeering` | `.../virtualNetworks/virtualNetworkPeerings` | `@azure/arm-network` 39 |
| `Network`         | `NetworkSecurityGroup` | `Microsoft.Network/networkSecurityGroups` | `@azure/arm-network` 39 |
| `Network`         | `ApplicationSecurityGroup` | `Microsoft.Network/applicationSecurityGroups` | `@azure/arm-network` 39 |
| `Network`         | `RouteTable` | `Microsoft.Network/routeTables` (user-defined routes) | `@azure/arm-network` 39 |
| `Network`         | `PublicIPAddress` | `Microsoft.Network/publicIPAddresses` | `@azure/arm-network` 39 |
| `Network`         | `NatGateway` | `Microsoft.Network/natGateways` | `@azure/arm-network` 39 |
| `Network`         | `LoadBalancer` | `Microsoft.Network/loadBalancers` (Standard) | `@azure/arm-network` 39 |
| `Network`         | `BastionHost` | `Microsoft.Network/bastionHosts` | `@azure/arm-network` 39 |
| `Network`         | `FirewallPolicy`       | `Microsoft.Network/firewallPolicies` | `@azure/arm-network` 39 |
| `Network`         | `FirewallRuleCollectionGroup` | `.../firewallPolicies/ruleCollectionGroups` (network, application, NAT rules) | `@azure/arm-network` 39 |
| `Network`         | `AzureFirewall`        | `Microsoft.Network/azureFirewalls` | `@azure/arm-network` 39 |
| `Network`         | `ApplicationGateway`   | `Microsoft.Network/applicationGateways` (v2, WAF_v2) | `@azure/arm-network` 39 |
| `Network`         | `VirtualNetworkGateway` | `Microsoft.Network/virtualNetworkGateways` (route-based VPN) | `@azure/arm-network` 39 |
| `Network`         | `LocalNetworkGateway`  | `Microsoft.Network/localNetworkGateways` | `@azure/arm-network` 39 |
| `Network`         | `VirtualNetworkGatewayConnection` | `Microsoft.Network/connections` (IPsec, VNet-to-VNet) | `@azure/arm-network` 39 |
| `Network`         | `PrivateEndpoint` | `Microsoft.Network/privateEndpoints` (+ DNS zone group) | `@azure/arm-network` 39 |
| `Network`         | `PrivateLinkService` | `Microsoft.Network/privateLinkServices` | `@azure/arm-network` 39 |
| `Network`         | `FlowLog` | `Microsoft.Network/networkWatchers/flowLogs` (VNet flow logs) | `@azure/arm-network` 39 |
| `Network`         | `PrivateDnsZone` | `Microsoft.Network/privateDnsZones` | `@azure/arm-privatedns` 4 |
| `Network`         | `PrivateDnsZoneLink` | `.../privateDnsZones/virtualNetworkLinks` | `@azure/arm-privatedns` 4 |
| `Network`         | `PrivateDnsRecordSet` | `.../privateDnsZones/{A,AAAA,CNAME,MX,PTR,SRV,TXT}` | `@azure/arm-privatedns` 4 |
| `Network`         | `DnsZone` | `Microsoft.Network/dnsZones` (public) | `@azure/arm-dns` 5 |
| `Network`         | `DnsRecordSet` | `.../dnsZones/{A,AAAA,CAA,CNAME,MX,NS,PTR,SRV,TXT}` (+ alias records) | `@azure/arm-dns` 5 |
| `Network`         | `DnsResolver` | `Microsoft.Network/dnsResolvers` (DNS Private Resolver) | `@azure/arm-dnsresolver` 1 |
| `Network`         | `DnsResolverInboundEndpoint` | `.../dnsResolvers/inboundEndpoints` | `@azure/arm-dnsresolver` 1 |
| `Network`         | `DnsResolverOutboundEndpoint` | `.../dnsResolvers/outboundEndpoints` | `@azure/arm-dnsresolver` 1 |
| `Network`         | `DnsForwardingRuleset` | `Microsoft.Network/dnsForwardingRulesets` (+ rules, network links) | `@azure/arm-dnsresolver` 1 |
| `FrontDoor`       | `Profile` | `Microsoft.Cdn/profiles` (Front Door Standard/Premium) | `@azure/arm-cdn` 10 |
| `FrontDoor`       | `Endpoint` | `.../profiles/afdEndpoints` | `@azure/arm-cdn` 10 |
| `FrontDoor`       | `OriginGroup` | `.../profiles/originGroups` (+ origins) | `@azure/arm-cdn` 10 |
| `FrontDoor`       | `Route` | `.../afdEndpoints/routes` | `@azure/arm-cdn` 10 |
| `FrontDoor`       | `CustomDomain` | `.../profiles/customDomains` (managed certificate) | `@azure/arm-cdn` 10 |
| `ContainerService`| `ManagedCluster`       | `Microsoft.ContainerService/managedClusters` (AKS) | `@azure/arm-containerservice` 25 |
| `ContainerService`| `AgentPool`            | `.../managedClusters/agentPools`                 | `@azure/arm-containerservice` 25 |
| `ContainerService`| `MaintenanceConfiguration` | `.../managedClusters/maintenanceConfigurations` (planned maintenance windows) | `@azure/arm-containerservice` 25 |
| `ContainerService`| `TrustedAccessRoleBinding` | `.../managedClusters/trustedAccessRoleBindings` | `@azure/arm-containerservice` 25 |
| `ContainerService`| `ManagedNamespace`     | `.../managedClusters/managedNamespaces`          | `@azure/arm-containerservice` 25 |
| `ContainerService`| `IdentityBinding`      | `.../managedClusters/identityBindings`           | `@azure/arm-containerservice` 25 |
| `ContainerService`| `Snapshot`             | `Microsoft.ContainerService/snapshots` (node pool snapshots) | `@azure/arm-containerservice` 25 |
| `ContainerServiceFleet` | `Fleet`          | `Microsoft.ContainerService/fleets` (Fleet Manager, hubless or with a hub) | `@azure/arm-containerservicefleet` 2 |
| `ContainerServiceFleet` | `FleetMember`    | `.../fleets/members`                 | `@azure/arm-containerservicefleet` 2 |
| `ContainerServiceFleet` | `UpdateStrategy` | `.../fleets/updateStrategies`        | `@azure/arm-containerservicefleet` 2 |
| `ContainerServiceFleet` | `AutoUpgradeProfile` | `.../fleets/autoUpgradeProfiles` | `@azure/arm-containerservicefleet` 2 |
| `ContainerServiceFleet` | `ManagedNamespace` | `.../fleets/managedNamespaces` (hub fleets) | `@azure/arm-containerservicefleet` 2 |
| `DataProtection`  | `BackupVault`          | `Microsoft.DataProtection/backupVaults` | `@azure/arm-dataprotection` 5 |
| `DataProtection`  | `BackupPolicy`         | `.../backupVaults/backupPolicies` | `@azure/arm-dataprotection` 5 |
| `DataProtection`  | `BackupInstance`       | `.../backupVaults/backupInstances` (Backup for AKS, blobs, disks) | `@azure/arm-dataprotection` 5 |
| `KubernetesConfiguration` | `Extension`    | `Microsoft.KubernetesConfiguration/extensions` (cluster extensions: Flux, Dapr, Backup, Azure ML...) | `@azure/arm-kubernetesconfiguration-extensions` 1 |
| `KubernetesConfiguration` | `FluxConfiguration` | `Microsoft.KubernetesConfiguration/fluxConfigurations` (GitOps) | `@azure/arm-kubernetesconfiguration-fluxconfigurations` 1 |
| `ContainerRegistry`| `Registry`            | `Microsoft.ContainerRegistry/registries`         | `@azure/arm-containerregistry` 13 |
| `ContainerRegistry`| `Image`               | image built with local Docker, pushed with Entra ID | Docker CLI + registry API |
| `ContainerInstance`| `ContainerGroup`      | `Microsoft.ContainerInstance/containerGroups`    | `@azure/arm-containerinstance` 11 |
| `Compute`         | `VirtualMachine`       | `Microsoft.Compute/virtualMachines` (Linux, + its NIC, data disks) | `@azure/arm-compute` 25 |
| `Compute`         | `ManagedDisk`          | `Microsoft.Compute/disks` (empty data disks) | `@azure/arm-compute` 25 |
| `Compute`         | `AvailabilitySet`      | `Microsoft.Compute/availabilitySets` (Aligned) | `@azure/arm-compute` 25 |
| `Compute`         | `VirtualMachineScaleSet` | `Microsoft.Compute/virtualMachineScaleSets` (Flexible, Linux) | `@azure/arm-compute` 25 |
| `Storage`         | `StorageAccount`       | `Microsoft.Storage/storageAccounts`              | `@azure/arm-storage` 21     |
| `Storage`         | `BlobContainer`        | `.../blobServices/default/containers`            | `@azure/arm-storage` 21     |
| `Storage`         | `Queue`                | `.../queueServices/default/queues` | `@azure/arm-storage` 21 |
| `Storage`         | `Table`                | `.../tableServices/default/tables` | `@azure/arm-storage` 21 |
| `Storage`         | `FileShare`            | `.../fileServices/default/shares` | `@azure/arm-storage` 21 |
| `Storage`         | `ManagementPolicy`     | `.../managementPolicies/default` (lifecycle rules) | `@azure/arm-storage` 21 |
| `KeyVault`        | `Vault`                | `Microsoft.KeyVault/vaults`                      | `@azure/arm-keyvault` 6     |
| `KeyVault`        | `Secret`               | secret (data plane) | `@azure/keyvault-secrets` 4 |
| `KeyVault`        | `Key`                  | key, with rotation policy (data plane) | `@azure/keyvault-keys` 4 |
| `KeyVault`        | `Certificate`          | self-signed or issuer certificate (data plane) | `@azure/keyvault-certificates` 4 |
| `Authorization`   | `RoleAssignment`       | `Microsoft.Authorization/roleAssignments`        | `@azure/arm-authorization` 9 |
| `Authorization`   | `RoleDefinition`       | `Microsoft.Authorization/roleDefinitions` (custom roles) | `@azure/arm-authorization` 9 |
| `Web`             | `AppServicePlan`       | `Microsoft.Web/serverfarms`                      | `@azure/arm-appservice` 19  |
| `Web`             | `WebApp`               | `Microsoft.Web/sites` (Linux)                    | `@azure/arm-appservice` 19  |
| `Web`             | `StaticSite`           | `Microsoft.Web/staticSites` (Static Web Apps)    | `@azure/arm-appservice` 19  |
| `Web`             | `DeploymentSlot`       | `Microsoft.Web/sites/slots` | `@azure/arm-appservice` 19 |
| `Web`             | `HostnameBinding`      | `Microsoft.Web/sites/hostNameBindings` | `@azure/arm-appservice` 19 |
| `Web`             | `ManagedCertificate`   | `Microsoft.Web/certificates` (App Service managed) | `@azure/arm-appservice` 19 |
| `Web`             | `CertificateBinding`   | `.../hostNameBindings` (TLS binding) | `@azure/arm-appservice` 19 |
| `Functions`       | `FlexConsumptionPlan`  | `Microsoft.Web/serverfarms` (FC1)                | `@azure/arm-appservice` 19  |
| `Functions`       | `FunctionApp`          | `Microsoft.Web/sites` (`functionapp,linux`)      | `@azure/arm-appservice` 19  |
| `ContainerApps`   | `ManagedEnvironment`   | `Microsoft.App/managedEnvironments`              | `@azure/arm-appcontainers` 4 |
| `ContainerApps`   | `ContainerApp`         | `Microsoft.App/containerApps`                    | `@azure/arm-appcontainers` 4 |
| `ContainerApps`   | `Job`                  | `Microsoft.App/jobs` (manual, scheduled, event-driven) | `@azure/arm-appcontainers` 4 |
| `ContainerApps`   | `DaprComponent`        | `.../managedEnvironments/daprComponents` | `@azure/arm-appcontainers` 4 |
| `ContainerApps`   | `ManagedEnvironmentStorage` | `.../managedEnvironments/storages` (Azure Files) | `@azure/arm-appcontainers` 4 |
| `ServiceBus`      | `Namespace`            | `Microsoft.ServiceBus/namespaces`                | `@azure/arm-servicebus` 7   |
| `ServiceBus`      | `Queue`                | `.../namespaces/queues`                          | `@azure/arm-servicebus` 7   |
| `ServiceBus`      | `Topic`                | `.../namespaces/topics` | `@azure/arm-servicebus` 7 |
| `ServiceBus`      | `Subscription`         | `.../topics/subscriptions` (+ filter rules) | `@azure/arm-servicebus` 7 |
| `EventHubs`       | `Namespace`            | `Microsoft.EventHub/namespaces`                  | `@azure/arm-eventhub` 6     |
| `EventHubs`       | `EventHub`             | `.../namespaces/eventhubs`                       | `@azure/arm-eventhub` 6     |
| `EventHubs`       | `ConsumerGroup`        | `.../eventhubs/consumergroups`                   | `@azure/arm-eventhub` 6     |
| `CosmosDB`        | `DatabaseAccount`      | `Microsoft.DocumentDB/databaseAccounts` (`api`: NoSQL, MongoDB, Table, Gremlin, Cassandra) | `@azure/arm-cosmosdb` 17    |
| `CosmosDB`        | `SqlDatabase`          | `.../databaseAccounts/sqlDatabases`              | `@azure/arm-cosmosdb` 17    |
| `CosmosDB`        | `SqlContainer`         | `.../sqlDatabases/containers`                    | `@azure/arm-cosmosdb` 17    |
| `CosmosDB`        | `SqlRoleAssignment`    | `.../databaseAccounts/sqlRoleAssignments` (data-plane RBAC) | `@azure/arm-cosmosdb` 17 |
| `CosmosDB`        | `MongoDatabase`        | `.../databaseAccounts/mongodbDatabases` | `@azure/arm-cosmosdb` 17 |
| `CosmosDB`        | `MongoCollection`      | `.../mongodbDatabases/collections` (shard key, indexes) | `@azure/arm-cosmosdb` 17 |
| `CosmosDB`        | `Table`                | `.../databaseAccounts/tables` (Table API) | `@azure/arm-cosmosdb` 17 |
| `CosmosDB`        | `GremlinDatabase`      | `.../databaseAccounts/gremlinDatabases` | `@azure/arm-cosmosdb` 17 |
| `CosmosDB`        | `GremlinGraph`         | `.../gremlinDatabases/graphs` | `@azure/arm-cosmosdb` 17 |
| `CosmosDB`        | `CassandraKeyspace`    | `.../databaseAccounts/cassandraKeyspaces` | `@azure/arm-cosmosdb` 17 |
| `CosmosDB`        | `CassandraTable`       | `.../cassandraKeyspaces/tables` (schema) | `@azure/arm-cosmosdb` 17 |
| `Monitor`         | `LogAnalyticsWorkspace`| `Microsoft.OperationalInsights/workspaces`       | `@azure/arm-operationalinsights` 11 |
| `Monitor`         | `ApplicationInsights`  | `Microsoft.Insights/components` (workspace-based) | generic ARM API (`@azure/arm-resources`) |
| `Monitor`         | `DiagnosticSetting`    | `Microsoft.Insights/diagnosticSettings` | `@azure/arm-monitor` 8 |
| `Monitor`         | `ActionGroup`          | `Microsoft.Insights/actionGroups` | `@azure/arm-monitor` 8 |
| `Monitor`         | `MetricAlert`          | `Microsoft.Insights/metricAlerts` | `@azure/arm-monitor` 8 |
| `Monitor`         | `AzureMonitorWorkspace`| `Microsoft.Monitor/accounts` (managed Prometheus) | `@azure/arm-monitorworkspaces` 1 |
| `Monitor`         | `DataCollectionEndpoint`| `Microsoft.Insights/dataCollectionEndpoints` | `@azure/arm-monitor` 8 |
| `Monitor`         | `DataCollectionRule`   | `Microsoft.Insights/dataCollectionRules` | `@azure/arm-monitor` 8 |
| `Monitor`         | `DataCollectionRuleAssociation` | `Microsoft.Insights/dataCollectionRuleAssociations` | `@azure/arm-monitor` 8 |
| `Monitor`         | `Grafana`              | `Microsoft.Dashboard/grafana` (Managed Grafana) | `@azure/arm-dashboard` 2 |
| `Monitor`         | `PrometheusRuleGroup`  | `Microsoft.AlertsManagement/prometheusRuleGroups` | generic ARM API (`@azure/arm-resources`) |
| `CostManagement`  | `Budget`               | `Microsoft.Consumption/budgets` (subscription or resource group) | `@azure/arm-consumption` 10 |
| `EventGrid`       | `Topic`                | `Microsoft.EventGrid/topics` | `@azure/arm-eventgrid` 14 |
| `EventGrid`       | `SystemTopic`          | `Microsoft.EventGrid/systemTopics` | `@azure/arm-eventgrid` 14 |
| `EventGrid`       | `EventSubscription`    | `.../eventSubscriptions` (custom and system topics) | `@azure/arm-eventgrid` 14 |
| `AppConfiguration` | `ConfigurationStore`   | `Microsoft.AppConfiguration/configurationStores` | `@azure/arm-appconfiguration` 5 |
| `AppConfiguration` | `KeyValue`             | `.../configurationStores/keyValues` (+ Key Vault references) | `@azure/arm-appconfiguration` 5 |
| `Search`          | `SearchService`        | `Microsoft.Search/searchServices` (Azure AI Search) | `@azure/arm-search` 4 |
| `SignalR`         | `SignalR`              | `Microsoft.SignalRService/signalR` | `@azure/arm-signalr` 5 |
| `SignalR`         | `WebPubSub`            | `Microsoft.SignalRService/webPubSub` | `@azure/arm-webpubsub` 1 |
| `SignalR`         | `WebPubSubHub`         | `.../webPubSub/hubs` (event handlers, listeners) | `@azure/arm-webpubsub` 1 |
| `Communication`   | `CommunicationService` | `Microsoft.Communication/communicationServices` | `@azure/arm-communication` 5 |
| `Communication`   | `EmailService`         | `Microsoft.Communication/emailServices` | `@azure/arm-communication` 5 |
| `Communication`   | `EmailDomain`          | `.../emailServices/domains` (Azure- or customer-managed) | `@azure/arm-communication` 5 |
| `Communication`   | `SenderUsername`       | `.../domains/senderUsernames` | `@azure/arm-communication` 5 |
| `Governance`      | `ManagementLock`       | `Microsoft.Authorization/locks` (any scope) | `@azure/arm-locks` 2 |
| `Governance`      | `PolicyDefinition`     | `Microsoft.Authorization/policyDefinitions` (subscription) | `@azure/arm-policy` 8 |
| `Governance`      | `PolicyAssignment`     | `Microsoft.Authorization/policyAssignments` | `@azure/arm-policy` 8 |
| `CognitiveServices`| `Account`             | `Microsoft.CognitiveServices/accounts` (AI services, Azure OpenAI) | `@azure/arm-cognitiveservices` 9 |
| `CognitiveServices`| `Deployment`          | `.../accounts/deployments` (model deployments)   | `@azure/arm-cognitiveservices` 9 |
| `Sql`             | `Server`               | `Microsoft.Sql/servers`                          | `@azure/arm-sql` 11         |
| `Sql`             | `Database`             | `.../servers/databases`                          | `@azure/arm-sql` 11         |
| `Sql`             | `FirewallRule`         | `.../servers/firewallRules`                      | `@azure/arm-sql` 11         |
| `PostgreSQL`      | `Server`               | `Microsoft.DBforPostgreSQL/flexibleServers`      | `@azure/arm-postgresql-flexible` 10 |
| `PostgreSQL`      | `Database`             | `.../flexibleServers/databases`                  | `@azure/arm-postgresql-flexible` 10 |
| `PostgreSQL`      | `FirewallRule`         | `.../flexibleServers/firewallRules`              | `@azure/arm-postgresql-flexible` 10 |
| `MySQL`           | `Server`               | `Microsoft.DBforMySQL/flexibleServers` | `@azure/arm-mysql-flexible` 3 (API 2023-12-30) |
| `MySQL`           | `Database`             | `.../flexibleServers/databases` | `@azure/arm-mysql-flexible` 3 |
| `MySQL`           | `FirewallRule`         | `.../flexibleServers/firewallRules` | `@azure/arm-mysql-flexible` 3 |
| `MySQL`           | `Configuration`        | `.../flexibleServers/configurations` (server parameters) | `@azure/arm-mysql-flexible` 3 |
| `Cache`           | `ManagedRedis`         | `Microsoft.Cache/redisEnterprise` (+ `default` database; Azure Managed Redis) | `@azure/arm-redisenterprisecache` 5 |
| `Cache`           | `AccessPolicyAssignment` | `.../databases/accessPolicyAssignments` (Entra data access) | `@azure/arm-redisenterprisecache` 5 |
| `Cache`           | `Redis`                | `Microsoft.Cache/redis` (classic, existing caches) | `@azure/arm-rediscache` 8 |
| `Cache`           | `FirewallRule`         | `.../redis/firewallRules` | `@azure/arm-rediscache` 8 |
| `ApiManagement`   | `Service`              | `Microsoft.ApiManagement/service` (Consumption by default) | `@azure/arm-apimanagement` 10 |
| `ApiManagement`   | `Api`                  | `.../service/apis` (OpenAPI/WSDL import or inline operations) | `@azure/arm-apimanagement` 10 |
| `ApiManagement`   | `Policy`               | `.../service/policies`, `.../apis/policies` | `@azure/arm-apimanagement` 10 |
| `ApiManagement`   | `Product`              | `.../service/products` (+ API links) | `@azure/arm-apimanagement` 10 |
| `ApiManagement`   | `NamedValue`           | `.../service/namedValues` (plain, secret, Key Vault) | `@azure/arm-apimanagement` 10 |
| `ApiManagement`   | `Backend`              | `.../service/backends` | `@azure/arm-apimanagement` 10 |

`Azure.Authorization.BuiltInRole` lists the IDs of common built-in roles (Storage Blob Data Contributor,
Key Vault Secrets User, AcrPull, AKS RBAC Cluster Admin, Cognitive Services OpenAI User, ...);
`Azure.EventHubs.EventHubsRole` has the Event Hubs data roles, and `Azure.CosmosDB.CosmosDataRole` the Cosmos DB data-plane roles (granted with `SqlRoleAssignment`, not Azure RBAC). All IDs were verified against Azure's built-in role definitions (`az role definition list`).

## State in Azure Blob Storage

`Azure.blobState()` keeps Alchemy's state in a blob container, so a team or CI share it:

```ts
export default Alchemy.Stack(
  "MyApp",
  { providers: Azure.providers(), state: Azure.blobState({ account: "mystateaccount" }) },
  program,
);
```

It's Alchemy's own bucket state store over blobs: one JSON blob per resource (`<prefix>/<stack>/<stage>/...`),
and a lease blob per stage written with ETag-conditional writes, so a second deploy of the same stage fails fast
instead of interleaving. Secrets are sealed when a state encryption key is configured. It authenticates with
`DefaultAzureCredential` (needs **Storage Blob Data Contributor**), or `credential`, or `accountKey` /
`AZURE_STORAGE_KEY`; the container (`alchemy-state` by default) is created on first use.

## `alchemy unsafe nuke`

Every provider implements `list()`, so Alchemy's account-wide teardown sees Azure resources. Unlike other
providers' lists, it returns **only resources carrying Alchemy's ownership tags** (from any stack or stage):
nothing created outside Alchemy is ever a candidate. Resource groups are deleted first and take their contents
with them; untagged child resources (subnets, queues, databases, role assignments, ...) go with their parent.
Resources another resource manages (an AKS node resource group) are skipped.

```sh
alchemy unsafe nuke --dry-run                 # list what would be deleted
alchemy unsafe nuke --timeout 1800            # resource group deletes take minutes
alchemy unsafe nuke --include 'Azure.Network.*'
```

Soft-deleted Key Vaults and AI services accounts are not purged by nuke.

## Credentials

`Azure.providers()` resolves credentials lazily, on the first Azure call:

1. **An explicit credential** wins. Pass any `TokenCredential` from `@azure/identity`:
   ```ts
   providers: Azure.providers().pipe(
     Layer.provide(Azure.fromCredential(new AzureCliCredential(), { subscriptionId })),
   ),
   // or: Layer.provide(Azure.fromDefaultCredential({ subscriptionId }))
   ```
   `fromCredential` also takes `resourceManagerEndpoint` for sovereign clouds
   (`https://management.usgovcloudapi.net`, `https://management.chinacloudapi.cn`).
2. **Environment (CI):** `AZURE_SUBSCRIPTION_ID` (plus optional `AZURE_LOCATION`). The token comes from
   `DefaultAzureCredential`, so `AZURE_CLIENT_ID`/`AZURE_TENANT_ID`/`AZURE_CLIENT_SECRET`, GitHub Actions
   workload identity (`AZURE_FEDERATED_TOKEN_FILE`), managed identity and `az login` all work.
   On an Azure VM, the VM's managed identity comes before `az login` in that chain; set
   `AZURE_TOKEN_CREDENTIALS=AzureCliCredential` (or `dev`) to deploy as your CLI user.
3. **Alchemy profile:** `alchemy login` stores the `Azure` entry: a subscription ID, an optional service principal
   (tenant, client ID and secret, used through `ClientSecretCredential`), and a default location. Without a service
   principal the profile uses `DefaultAzureCredential`. The package registers this auth provider through its
   `alchemy.contributes` entry.

The deploying identity needs **Contributor** on the subscription (or the resource groups it deploys into). Role
assignments also need **User Access Administrator** or **Owner**. Missing resource provider namespaces
(`Microsoft.App`, `Microsoft.KeyVault`, ...) are registered on first use when the identity is allowed to.

## Behaviour

Every provider follows Alchemy's reconciler doctrine:

- **Observe, ensure, sync.** `reconcile` reads the live resource. It creates the resource if missing, then writes
  only the settings that differ from observed cloud state. A redeploy with no changes makes no write calls.
- **Ownership.** Taggable resources carry `alchemy::stack`, `alchemy::stage` and `alchemy::id` tags. `read` reports
  an untagged existing resource as unowned, so the engine refuses to adopt it unless you pass `--adopt`.
- **Deterministic names.** Generated names follow each type's Azure naming rules (lengths, allowed characters,
  global uniqueness) and stay stable across updates. Role assignment GUIDs derive from the resource's instance ID.
- **Replacement.** Changing `name`, `resourceGroup`, `location` or a create-only setting (`isHnsEnabled`, `kind`,
  Key Vault `softDeleteRetentionInDays`, queue `requiresSession`, ...) replaces the resource.
- **Long-running operations** are awaited through the SDK's pollers, and throttling (429) and 5xx responses are
  retried by the SDK pipeline. A role assignment for a just-created principal is retried while Entra replicates it.
- **Deletes** are idempotent: a 404 counts as already deleted. `Vault` with `purgeOnDelete: true` also purges the
  soft-deleted vault.

Errors are `AzureError` values (`_tag: "AzureError"`) carrying the SDK `RestError`'s `statusCode` and ARM `code`.

### Azure quirks handled

Found by the live suite against a real subscription:

- **Private DNS drops tag keys with `:`**, so DNS zones and links store the ownership tags as `alchemy__stack`
  etc. and translate them back on read.
- **Cosmos DB API 2026-07-15 rejects the `EnableServerless` capability.** `@azure/arm-cosmosdb` 17.1 can't
  express its replacement, `capacityMode`, so a pipeline policy on the Cosmos client rewrites it.
- **Azure SQL reports vCore SKUs split up** (`GP_S_Gen5_1` comes back as `GP_S_Gen5` + capacity 1); the
  database compares the service objective name.
- **Subnets report `defaultOutboundAccess` even when unset**; it's only compared when you set it.
- **AKS** rejects node resource group names over 80 characters, and failed with an opaque
  `InternalOperationError` for near-limit generated names. Generated cluster names are capped at 40 characters
  and the node resource group name is shortened deterministically when needed.
- **AKS add-ons and features** are only compared when set, so ones enabled elsewhere (portal, `az aks`, Azure
  Policy) are left alone. Updates resend the observed cluster with only the managed profiles changed. Managed
  namespace quotas need all four values, in millicores and mebibytes (`"1000m"`, `"1024Mi"`). Maintenance windows keep the
  start date Azure picks when none is pinned. Identity bindings need the `IdentityBindingPreview` feature
  (otherwise Azure answers 400 with no detail).
- **Fleet Manager adds `fleet.azure.com/*` labels to members**; they're ignored when comparing and kept on updates.
- **Backup vaults are always soft-delete-on**: the API rejects turning it off
  (`DppAlwaysOnSoftDeleteStateMandatory`). A deleted backup instance, AKS included, stays soft-deleted for 14+ days
  and blocks deleting its policy and the vault until Azure purges it, so destroying a stack with a backup instance
  fails at the policy until then. A deleted vault stays soft-deleted (empty, free) for about 24 hours with no
  purge API. Operational blob backup locks the storage account until the backup instance is deleted, so
  `BackupInstance.dependsOn` orders it after its role assignments. `validateForBackup` runs first, retrying
  permission errors while role assignments propagate. Most policy edits are refused, so a changed policy is
  created anew, instances move to it, and the old one is deleted.
- **Managed Grafana** only accepts the `Standard` tier for new instances.
- **Cluster extensions and Flux:** these SDKs drop Azure's error details, so the provider reads them from the
  response body. Protected settings are never returned, so a digest of them is kept to detect changes. Flux
  kustomization paths must be unique within a configuration. An extension's Helm upgrade times out when the
  nodes have no room for its new pods.
- **Data collection rules** come back with extra read-only fields and re-cased IDs; they're compared as a
  case-insensitive subset. Associations can't target a resource group.
- **Azure Monitor workspaces** create a managed `MA_<name>_<location>_managed` group, deleted with the workspace
  and never listed by nuke.
- **Eventual consistency:** a DNS zone right after its link was deleted still reports nested resources;
  the delete is retried.
- **Container Instances answers a delete with the deleted group** (a 200 with a body); the fake ARM mirrors it.
- **Network writes are serialized and throttled.** Bastion reports its network as "not found" while peerings
  or subnets are still updating; load balancers answer 429 `RetryableError` under load; a DNS resolver can't be
  deleted while it has endpoints (deleting it removes them first). All are retried.
- **An internal load balancer's pool members must be in its virtual network** (`NetworkInterfaceAndInternalLoadBalancerMustUseSameVnet`).
- **A peering is `Initiated` until the other direction exists**, then both are `Connected`.
- **Front Door custom domains are flaky to create.** Azure intermittently fails them with
  `AfdDomainValidationFailedOnKeyVaultException` ("an error on our end"). The provider deletes the failed domain
  and creates it again (4 tries), but in live testing creation failed in 4 of 5 runs. Identical requests from the
  CLI, the SDK and a minimal stack succeeded, so the cause wasn't found. The resource is covered offline;
  the live `afd-domain:` test is expected to be flaky.
- **Key Vault secrets, keys and certificates live in the vault's data plane**, which ARM permissions don't
  cover. `grantDeployerAccess: true` on the vault gives the deploying identity `Key Vault Administrator` (or an
  access policy) and removes it again on delete; new role assignments take a minute or two to apply, and the
  data-plane resources wait for them. A disabled secret's value can't be read back, so it is compared with the
  last deployed value. Azure adds a "notify 30 days before expiry" action to every key rotation policy.
- **App Service custom domains need public DNS first** (a CNAME to the app and a TXT `asuid.<host>` record with
  `customDomainVerificationId`), and a managed certificate is issued only after the host name is bound, so TLS is
  a separate `CertificateBinding`. Covered offline only: our test DNS zones aren't delegated. Slots need Standard
  (S1) or higher.
- **A storage account has one lifecycle policy**, so `ManagementPolicy` owns all its rules.
- **Service Bus gives every subscription a match-all `$Default` rule.** It's left alone unless you pass `rules`;
  then the rules are exactly that list. Topics need a Standard or Premium namespace.
- **Diagnostic settings** report no `logAnalyticsDestinationType` both for the default and for resource types
  that ignore it, so a missing value counts as in sync. Settings outlive their target, so they're deleted explicitly.
- **Budgets start on the first of a month**: by default the month they're created in, kept afterwards.
- **Event Grid topic names may not start with `EventGrid-` or `Microsoft-`**; generated names get a `t-` prefix.
  With a `deliveryIdentity`, Event Grid checks the identity's role on the destination when the subscription is
  written, so writes retry while a role granted in the same deploy propagates. Azure never returns a webhook's
  query string: a change to it is detected from the props.
- **App Configuration key-values are written through ARM**, which uses the store's access keys
  (`armAuthenticationMode: "Local"`); with `disableLocalAuth`, use `"Pass-through"` and give the deployer
  `App Configuration Data Owner`. Free stores are limited to one per subscription and aren't soft-deleted.
- **Locks block destroying what they cover**, and the engine deletes a resource before what it depends on: list
  the covered resources in `ManagementLock.dependsOn` so the lock is removed first. A `ReadOnly` lock also blocks
  POST actions such as listing storage keys. Policy assignments and definitions carry no tags, so ownership is kept
  in `metadata`. Custom roles are tenant-wide by name and outlive a resource group they're scoped to, so destroy
  deletes them explicitly; a role assignment retries while a new custom role replicates.
- **Free tiers are one per subscription** (AI Search) or per subscription and region (SignalR, Web PubSub), and a
  region can run out of Search capacity (eastus2 answered `InsufficientResourcesAvailable`; the live test uses
  eastus, override with `AZURE_SEARCH_LOCATION`). Search indexes and indexers are data plane and not managed.
- **Container Apps job and Dapr secrets are write-only**: jobs keep a keyed digest in a tag, Dapr components are
  compared through `listSecrets`, and environment storage keys against the last deployed value. Azure doesn't
  validate Dapr metadata, scaler connections or share keys on write.
- **Communication Services email:** Azure-managed domains are always named `AzureManagedDomain`. A
  customer-managed domain sends only after Azure verifies the records in `verificationRecords`; starting the check
  is left to you, since it only succeeds once the records resolve publicly. Linked domains must share the
  service's data location.
- **Azure Cache for Redis is retiring:** Azure refuses to create new classic caches, so `Cache.Redis` is for
  existing caches (tested offline only); use `Cache.ManagedRedis`. A Managed Redis name plus the region's display
  name may be at most 62 characters, so generated names are capped at 40. Access keys are off by default; grant
  data access with `Cache.AccessPolicyAssignment`.
- **MySQL flexible servers:** `@azure/arm-mysql-flexible` 3.1 speaks API 2021-05-01 and ignores its `apiVersion`
  option, so a pipeline policy moves it to the GA API 2023-12-30 (MySQL 8.4). Near-limit generated server names
  failed with an opaque `InternalServerError` minutes into creation, so they're capped at 40 characters.
  `Configuration` restores the parameter's default on delete; static parameters need a restart (`pendingRestart`).
- **API Management soft-deletes services for 48 hours**, holding the name and quota, so `Service` purges its own
  service on delete (by exact name and location; `purgeOnDelete: false` keeps it). Azure reformats policy XML and
  never returns imported API definitions, so a re-import follows a change to the `import` prop. A service-wide
  policy can't contain `<base />`; policies and backends using `{{named-value}}` must come after it (interpolate
  the named value's `displayName`). Azure emails `publisherEmail` when a service activates.
- **Flexible scale sets accept only user-assigned identities.** With `upgradeMode: "Manual"`, size and network
  changes reach only new instances. Data disks attached through `VirtualMachine.dataDisks` are detached, not
  deleted, with the VM; shrinking a managed disk replaces it.
- **Cosmos DB accounts serve one API**, chosen at creation (`api`). In MongoDB accounts `<db>.<collection>` may not
  exceed 120 bytes (generated names are kept short), and a unique index on a sharded collection must include the
  shard key. Cassandra tables report TTL off as `defaultTtl: 0`; columns can be added in place, key changes replace.
- **Azure Firewall fails with `InternalServerError`** when it is created while its policy's rule group is still
  being written, or while other gateways are being built in the same VNet: pass the rule group's
  `firewallPolicyId` and keep the firewall out of a VNet busy with other gateways (the provider retries twice).
  Firewall Basic needs an `AzureFirewallManagementSubnet` and a second public IP, and its policy can't use DNS
  settings.
- **Application Gateway v2 autoscale** needs `maxCapacity` between 2 and 125 (`minCapacity` can be 0).
- **VPN connections:** Azure returns the gateway references without `properties`, which crashes the
  `@azure/arm-network` 39 deserializer, so connections go through a client that fills them in. The non-AZ VPN SKUs
  are deprecated: the default is VpnGw1AZ, which needs a zone-redundant Standard public IP.
- **Gateways are slow:** VPN gateways take 30-45 minutes to create and ~11 to delete, Application Gateway v2 13-21
  to create, Firewall Basic ~8 each way. Subnet writes in a VNet with several gateways are throttled (429) and
  retried for up to 5 minutes; a public IP still held by a gateway is retried for up to 10.
- **Region capacity:** Burstable PostgreSQL SKUs can be `SkuNotAvailable` for a subscription in a region
  (eastus2 here). That's an Azure restriction, not a bug: pass another `location`.

## Development

```sh
bun install
bun run typecheck      # tsc 7
bun run test           # unit tests + engine lifecycle tests (no Azure account needed)
ALCHEMY_AZURE_LIVE=1 AZURE_SUBSCRIPTION_ID=... bun run test:live   # real subscription
# the firewall / application gateway / VPN test is hourly-billed (~45 min): add ALCHEMY_AZURE_LIVE_GATEWAYS=1
# one live phase at a time: network | data: | compute: | aks: | webplan | more: | state: | observe: | netx:
# per-service live files: test/live/{KeyVault,StorageAndServiceBus,WebSlots,MonitorAndBudget,EventGridAndAppConfig,
#   SearchAndSignalR,ContainerAppsJobs,Governance,Communication,Cache,MySQL,ApiManagement,ComputeExtras,
#   CosmosApis,NetworkGateways}.test.ts
ALCHEMY_AZURE_LIVE=1 AZURE_SUBSCRIPTION_ID=... AZURE_LOCATION=eastus2 \
  bun test test/live/Platform.test.ts --timeout 3600000 -t network
```

The engine tests (`test/engine`) run the real Alchemy engine and the real Azure SDK clients against an in-memory fake
of Azure Resource Manager (`test/support/FakeArm.ts`, served over HTTPS with a checked-in self-signed localhost
certificate). They cover create, no-op redeploy, in-place update, replacement and destroy for every resource type.
Password and secret props are never stored in outputs; a keyed digest in a tag detects rotation.
They check the wiring, not Azure's semantics: use the live suite for those. Each live test deploys, redeploys
unchanged and asserts Azure received zero write requests (an `additionalPolicies` request recorder), then destroys
everything. The SKUs are the cheapest available; a full live run costs well under a dollar.

## Relationship to `@alchemy.run/azure`

The Alchemy monorepo has an unreleased `packages/azure` built on Alchemy's generated `@distilled.cloud/azure` client.
This package instead targets Microsoft's official SDK. Both register a contribution named `azure`, so install only one.
