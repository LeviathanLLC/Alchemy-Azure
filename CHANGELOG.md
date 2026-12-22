# Changelog

## Unreleased

AKS, complete:

- `ContainerService.ManagedCluster` features: Container Insights, managed Prometheus, Key Vault Secrets Store CSI
  driver, Azure Policy, application routing (managed NGINX, Azure DNS), Istio service mesh, image cleaner, cost
  analysis, KMS etcd encryption, Defender, KEDA, VPA, CSI storage drivers, cluster autoscaler profile, node
  auto-provisioning, KAITO, LTS support plan, node resource group lockdown, run command off, SSH key, outbound load
  balancer and NAT gateway settings, Advanced Container Networking Services, private DNS zone, custom kubelet
  identity, and `addonIdentities`. Unset features are left as they are. The system pool gains OS disk type, pod
  subnet, host encryption, upgrade settings, labels and taints.
- `ContainerService.AgentPool`: upgrade settings, scale-down mode, trusted launch, host ports, ASGs, OS disk
  type and size, kubelet disk, pod subnet, node public IPs, spot max price, host encryption, FIPS, Ultra SSD, GPU
  (MIG, driver), workload runtime, kubelet and Linux OS config, placement/capacity/host groups, message of the
  day, creation from a snapshot, and `ignorePodDisruptionBudgetOnDelete`.
- New: `ContainerService.MaintenanceConfiguration`, `TrustedAccessRoleBinding`, `ManagedNamespace`, `Snapshot`
  and `IdentityBinding` (preview feature).
- New `ContainerServiceFleet` (Fleet Manager): `Fleet`, `FleetMember`, `UpdateStrategy`, `AutoUpgradeProfile`,
  `ManagedNamespace`.
- New `KubernetesConfiguration`: cluster `Extension` and Flux `FluxConfiguration` (GitOps).
- New `DataProtection` (Azure Backup): `BackupVault`, `BackupPolicy`, `BackupInstance`, for Backup for AKS, blobs
  and disks.
- Monitor for AKS: `AzureMonitorWorkspace`, `DataCollectionEndpoint`, `DataCollectionRule`,
  `DataCollectionRuleAssociation`, Managed `Grafana`, `PrometheusRuleGroup`.
- AKS, Fleet, backup, networking, monitoring and Grafana roles in `Authorization.BuiltInRole`.
- Fix: `KubernetesConfiguration.Extension` keeps `principalId` stable across updates, so role assignments on it
  are no longer replaced.
- Fix: a cluster update retried after "another operation is in progress" re-reads the cluster, so it no longer
  undoes a concurrent node pool update.

## 0.1.0-beta.0 (2026-12-21)

First release. Targets `alchemy@2.0.0-beta.88` and Effect 4.2.

- 134 resource types across Resources, ManagedIdentity, Network, Compute, ContainerService (AKS),
  ContainerRegistry, ContainerInstance, ContainerApps, Monitor (Log Analytics, Application Insights), Web (App Service, Static Web Apps), Functions (Flex
  Consumption), Storage, KeyVault, Authorization, ServiceBus, EventHubs, CosmosDB (accounts, SQL databases, containers, data-plane role assignments), Sql, PostgreSQL and
  CognitiveServices (AI services accounts and model deployments), built on the official `@azure/arm-*` SDKs.
- Networking: VNet peering, route tables (and `Subnet.routeTableId`), application security groups (in NSG
  rules and on VMs), Standard load balancers (VMs join pools with `loadBalancerBackendPoolIds`), Azure Bastion,
  Private Link services, VNet flow logs, public DNS zones and record sets (including alias records), private DNS
  record sets, DNS Private Resolver (endpoints, forwarding rulesets) and Azure Front Door (profiles, endpoints,
  origin groups, routes, custom domains).
- App building blocks: Key Vault secrets, keys (rotation policies) and certificates through the vault's data plane
  (`Vault.grantDeployerAccess`), Storage queues, tables, file shares and lifecycle policies, Service Bus topics and
  subscriptions (filter rules), Event Grid topics, system topics and event subscriptions, App Configuration stores
  and key-values, App Service deployment slots, custom host names, managed certificates and TLS bindings, Monitor
  diagnostic settings, action groups and metric alerts, and Cost Management budgets.
- Platform services: Azure AI Search, SignalR and Web PubSub (hubs), Container Apps jobs, Dapr components and
  environment storage, Communication Services and Email (services, domains, sender usernames), and governance:
  management locks, custom role definitions, policy definitions and policy assignments.
- Hourly-billed services: Azure Managed Redis (and classic Azure Cache for Redis for existing caches), MySQL
  flexible servers, API Management (APIs, policies, products, named values, backends), managed disks, availability
  sets, Flexible VM scale sets, Cosmos DB MongoDB, Table, Gremlin and Cassandra APIs, Azure Firewall with firewall
  policies, Application Gateway v2, and site-to-site VPN gateways and connections.
- `Azure.blobState()`: Alchemy state in Azure Blob Storage, with per-stage leases.
- `alchemy unsafe nuke` support that only ever lists Alchemy-owned resources.
- Live-tested against a real subscription: every resource type redeploys with zero write requests.
