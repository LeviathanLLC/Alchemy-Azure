import type {
  AgentPool as SdkAgentPool,
  ManagedCluster as SdkManagedCluster,
  ManagedClusterAgentPoolProfile,
} from "@azure/arm-containerservice";
import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { createHash } from "node:crypto";
import {
  azure,
  desiredTags,
  ensureRegistered,
  ignoreNotFound,
  isOwned,
  orUndefinedIfNotFound,
  physicalName,
  resolveLocation,
  tagsDiffer,
  userTags,
} from "../Arm.ts";
import { armDiff } from "../internal/Diff.ts";
import type { Providers } from "../Providers.ts";
import { retryBusy } from "./AgentPool.ts";
import { containerServiceClient } from "./Client.ts";
import { listOwned } from "../internal/List.ts";
import {
  addonIdentities,
  featurePatch,
  featureView,
  type AddonIdentity,
  type AdvancedNetworkingProps,
  type ClusterFeatureProps,
  type LoadBalancerProps,
  type NatGatewayProps,
} from "./ClusterFeatures.ts";
import {
  labelsView,
  observedScale,
  poolScale,
  taintsView,
  upgradeView,
  type PoolUpgradeSettings,
} from "./PoolSettings.ts";

export { poolScale } from "./PoolSettings.ts";
export type * from "./ClusterFeatures.ts";
export type { PoolUpgradeSettings } from "./PoolSettings.ts";

export interface SystemPoolProps {
  /** Pool name: 1-12 lowercase letters and digits. Changing it replaces the cluster. @default "system" */
  name?: string;
  /** VM size of the nodes. Changing it replaces the cluster. @default "Standard_D2s_v5" */
  vmSize?: string;
  /** Node count, when autoscaling is off. @default 1 */
  count?: number;
  /** Autoscale between `minCount` and `maxCount` nodes. Setting both enables autoscaling. */
  minCount?: number;
  maxCount?: number;
  /** Availability zones, e.g. `["1", "2", "3"]`. Changing them replaces the cluster. */
  zones?: string[];
  /** Node OS. Changing it replaces the cluster. @default Azure's default (Ubuntu) */
  osSKU?: "Ubuntu" | "AzureLinux";
  /** ARM ID of the subnet for the nodes. Changing it replaces the cluster. @default an AKS-managed network */
  vnetSubnetId?: string;
  /** Max pods per node. Changing it replaces the cluster. */
  maxPods?: number;
  /** OS disk size in GB. Changing it replaces the cluster. */
  osDiskSizeGB?: number;
  /** `Ephemeral` keeps the OS disk on the VM's local storage. Changing it replaces the cluster. @default Azure's choice for the VM size */
  osDiskType?: "Managed" | "Ephemeral";
  /** ARM ID of a subnet for pod IPs (dynamic pod IP allocation). Changing it replaces the cluster. */
  podSubnetId?: string;
  /** Encrypt the nodes' disks and caches at the host. Changing it replaces the cluster. */
  enableEncryptionAtHost?: boolean;
  /** How the pool is upgraded. Updated in place. */
  upgradeSettings?: PoolUpgradeSettings;
  /** Kubernetes labels on the nodes. Unset: left alone. */
  nodeLabels?: Record<string, string>;
  /**
   * Taints on the nodes. `["CriticalAddonsOnly=true:NoSchedule"]` keeps
   * application pods off the system pool. Unset: left alone.
   */
  nodeTaints?: string[];
}

export interface ClusterNetworkProps {
  /** @default "azure" */
  plugin?: "azure" | "kubenet" | "none";
  /** `overlay` gives pods IPs from `podCidr` instead of the subnet. @default "overlay" with the azure plugin */
  pluginMode?: "overlay";
  /** Network policy engine. @default "cilium" with the cilium dataplane, otherwise none */
  policy?: "azure" | "calico" | "cilium" | "none";
  /** @default "cilium" with the azure plugin in overlay mode */
  dataplane?: "azure" | "cilium";
  podCidr?: string;
  serviceCidr?: string;
  dnsServiceIP?: string;
  /** @default "loadBalancer" */
  outboundType?: "loadBalancer" | "managedNATGateway" | "userAssignedNATGateway" | "userDefinedRouting";
  /** Outbound settings of the cluster's load balancer. Updated in place. */
  loadBalancer?: LoadBalancerProps;
  /** Outbound settings of the managed NAT gateway. Updated in place. */
  natGateway?: NatGatewayProps;
  /**
   * Advanced Container Networking Services (observability, and FQDN/L7
   * security with Cilium). Billed per node. Updated in place.
   */
  advancedNetworking?: AdvancedNetworkingProps | false;
}

export interface ManagedClusterProps extends ClusterFeatureProps {
  /** Resource group to create the cluster in. Changing it replaces the cluster. */
  resourceGroup: string;
  /** Name of the cluster (1-63 characters). Generated when omitted. Changing it replaces the cluster. */
  name?: string;
  /**
   * Location of the cluster. Changing it replaces the cluster.
   * @default the resource group's location
   */
  location?: string;
  /**
   * Kubernetes version, e.g. `"1.33"`. Raising it upgrades the cluster in
   * place; Azure refuses downgrades and skipping minor versions.
   * @default Azure's default version at creation, then left alone
   */
  kubernetesVersion?: string;
  /** DNS prefix of the API server FQDN. Changing it replaces the cluster. @default the cluster name */
  dnsPrefix?: string;
  /** Control plane tier: `Standard` adds an uptime SLA. @default "Free" */
  tier?: "Free" | "Standard" | "Premium";
  /** The system node pool, created with the cluster. Add user pools with `Azure.ContainerService.AgentPool`. */
  systemPool?: SystemPoolProps;
  /** Cluster networking. Changing it replaces the cluster. */
  network?: ClusterNetworkProps;
  /**
   * ARM ID of a user-assigned identity for the control plane. Required to
   * use a custom subnet with a pre-assigned role. Changing it replaces the
   * cluster. @default a system-assigned identity
   */
  identityId?: string;
  /**
   * Entra ID (Azure AD) integration. Once enabled it can't be turned off.
   * With `azureRbac`, access is granted with Azure role assignments such as
   * `Azure Kubernetes Service RBAC Cluster Admin`, and the kubeconfig needs
   * `kubelogin`.
   */
  entra?: { adminGroupObjectIds?: string[]; azureRbac?: boolean };
  /**
   * Disable the local admin account, so access is only through Entra ID.
   * Requires `entra`. @default false
   */
  disableLocalAccounts?: boolean;
  /**
   * Enable the OIDC issuer and workload identity, so pods can use federated
   * managed identities (`Azure.ManagedIdentity.FederatedIdentityCredential`).
   * @default true
   */
  workloadIdentity?: boolean;
  /** Automatic upgrades. @default { channel: "patch", nodeOS: "NodeImage" } */
  autoUpgrade?: {
    channel?: "none" | "patch" | "stable" | "rapid" | "node-image";
    nodeOS?: "None" | "Unmanaged" | "NodeImage" | "SecurityPatch";
  };
  /** CIDRs allowed to reach the API server. Empty: anyone. */
  authorizedIpRanges?: string[];
  /** Private API server, reachable only from the network. Changing it replaces the cluster. */
  privateCluster?: boolean;
  /**
   * Private DNS zone of a private cluster: `"system"`, `"none"`, or the ARM ID
   * of your own zone. Changing it replaces the cluster. @default "system"
   */
  privateDnsZone?: string;
  /**
   * ARM ID of a user-assigned identity for the kubelet (pulling images,
   * attaching disks). Needs a user-assigned control plane identity
   * (`identityId`) with Managed Identity Operator on it. Changing it replaces
   * the cluster. @default an AKS-created identity
   */
  kubeletIdentityId?: string;
  /**
   * Resource group AKS creates for the nodes. Changing it replaces the cluster.
   * @default `MC_<group>_<cluster>_<location>`, shortened deterministically when over Azure's 80-character limit
   */
  nodeResourceGroup?: string;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface ManagedClusterAttributes {
  /** Name of the cluster. */
  name: string;
  /** Name of the cluster (alias of `name`). */
  clusterName: string;
  /** ARM ID of the cluster. */
  clusterId: string;
  /** Resource group of the cluster. */
  resourceGroup: string;
  /** Location of the cluster. */
  location: string;
  /** API server FQDN (the private FQDN for private clusters). */
  fqdn: string | undefined;
  /** Running Kubernetes version. */
  kubernetesVersion: string | undefined;
  /** OIDC issuer URL, for federated identity credentials. Empty when `workloadIdentity` is off. */
  oidcIssuerUrl: string;
  /** Resource group AKS manages the nodes in (`MC_...`). */
  nodeResourceGroup: string | undefined;
  /** Object ID of the control plane's system-assigned identity; empty with a user-assigned one. */
  principalId: string;
  /** Identity the nodes use to pull images: grant it `AcrPull`. */
  kubeletIdentity: { objectId: string; clientId: string; resourceId: string };
  /**
   * User kubeconfig (YAML). Without Entra this carries a client
   * certificate; with Entra it runs `kubelogin` to get a token.
   */
  kubeConfig: Redacted.Redacted<string>;
  /**
   * Identities AKS created for enabled add-ons, keyed by feature:
   * `keyVaultSecretsProvider`, `azurePolicy`, `applicationRouting`, and
   * `containerInsights` when Azure reports one (it didn't with managed
   * identity auth in live testing). Grant them access, e.g. Key Vault Secrets User for
   * `keyVaultSecretsProvider` or DNS Zone Contributor for `applicationRouting`.
   */
  addonIdentities: Record<string, AddonIdentity>;
  /** User tags. */
  tags: Record<string, string>;
}

export interface ManagedCluster extends Resource<
  "Azure.ContainerService.ManagedCluster",
  ManagedClusterProps,
  ManagedClusterAttributes,
  never,
  Providers
> {}

/**
 * An Azure Kubernetes Service cluster (`Microsoft.ContainerService/managedClusters`)
 * with its system node pool. Workload identity, the OIDC issuer and patch
 * auto-upgrades are on by default; networking defaults to Azure CNI overlay
 * with the Cilium dataplane.
 *
 * Creating a cluster takes 5-10 minutes. Node pools other than the system
 * pool are separate `Azure.ContainerService.AgentPool` resources, which
 * cluster updates never touch.
 *
 * Changing a setting AKS can't update in place (networking, the system
 * pool's VM size or zones, private cluster) replaces the whole cluster. To
 * change the system pool's VM size without that, add a new `AgentPool`
 * with `mode: "System"` first.
 *
 * ### Creating a Cluster
 * **Example:** Cluster in a VNet, pulling from ACR
 * ```typescript
 * const cluster = yield* Azure.ContainerService.ManagedCluster("aks", {
 *   resourceGroup: group.resourceGroupName,
 *   systemPool: { vmSize: "Standard_D4s_v5", minCount: 1, maxCount: 3, vnetSubnetId: nodes.subnetId },
 * });
 * yield* Azure.Authorization.RoleAssignment("aks-acr-pull", {
 *   scope: registry.registryId,
 *   roleDefinitionId: Azure.Authorization.BuiltInRole.AcrPull,
 *   principalId: cluster.kubeletIdentity.objectId,
 *   principalType: "ServicePrincipal",
 * });
 * ```
 *
 * ### Add-ons and Features
 * **Example:** Monitoring, Key Vault secrets, managed ingress and KEDA
 * ```typescript
 * const cluster = yield* Azure.ContainerService.ManagedCluster("aks", {
 *   resourceGroup: group.resourceGroupName,
 *   tier: "Standard",
 *   containerInsights: { logAnalyticsWorkspaceId: logs.workspaceId },
 *   managedPrometheus: true,
 *   keyVaultSecretsProvider: { rotation: true },
 *   applicationRouting: { dnsZoneIds: [zone.zoneId] },
 *   keda: true,
 *   costAnalysis: true,
 *   autoscalerProfile: { scaleDownUnneededTime: "5m", expander: "least-waste" },
 *   network: { loadBalancer: { managedOutboundIPs: 2, idleTimeoutInMinutes: 10 } },
 * });
 * yield* Azure.Authorization.RoleAssignment("csi-reads-secrets", {
 *   scope: vault.vaultId,
 *   roleDefinitionId: Azure.Authorization.BuiltInRole.KeyVaultSecretsUser,
 *   principalId: cluster.addonIdentities.keyVaultSecretsProvider.objectId,
 *   principalType: "ServicePrincipal",
 * });
 * ```
 * Features left unset are left as they are in Azure; set one to `false` to
 * turn it off.
 *
 * ### Workload Identity
 * **Example:** Let a Kubernetes service account act as a managed identity
 * ```typescript
 * yield* Azure.ManagedIdentity.FederatedIdentityCredential("api-sa", {
 *   resourceGroup: identity.resourceGroup,
 *   identityName: identity.name,
 *   issuer: cluster.oidcIssuerUrl,
 *   subject: "system:serviceaccount:default:api",
 * });
 * ```
 *
 * @resource
 */
export const ManagedCluster = Resource<ManagedCluster>("Azure.ContainerService.ManagedCluster");

/**
 * Generated names stay well under AKS's 63-character limit: with a long
 * resource group, near-limit cluster names and DNS prefixes made cluster
 * creation fail with an opaque `InternalOperationError` in live testing.
 */
const clusterName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 40 });

const getCluster = (resourceGroup: string, name: string) =>
  Effect.flatMap(containerServiceClient, (client) =>
    orUndefinedIfNotFound(azure("managedClusters.get", () => client.managedClusters.get(resourceGroup, name))),
  );

const getKubeConfig = (resourceGroup: string, name: string) =>
  Effect.flatMap(containerServiceClient, (client) =>
    azure("managedClusters.listClusterUserCredentials", () =>
      client.managedClusters.listClusterUserCredentials(resourceGroup, name),
    ),
  ).pipe(
    Effect.map((result) => {
      const value = result.kubeconfigs?.[0]?.value;
      return Redacted.make(value ? new TextDecoder().decode(value) : "");
    }),
  );

const systemPoolName = (news: ManagedClusterProps) => news.systemPool?.name ?? "system";

/**
 * AKS's default node resource group, `MC_<group>_<cluster>_<location>`, must
 * fit in 80 characters. Longer ones are shortened with a hash of the full
 * name, so the result is stable across deploys.
 */
export const nodeResourceGroupName = (resourceGroup: string, cluster: string, location: string) => {
  const full = `MC_${resourceGroup}_${cluster}_${location}`;
  if (full.length <= 80) return undefined; // AKS's own default fits.
  const hash = createHash("sha256").update(full.toLowerCase()).digest("hex").slice(0, 8);
  return `MC_${resourceGroup.slice(0, 30)}_${cluster.slice(0, 25)}_${hash}`;
};

/** The system pool settings updated in place, normalized for comparison. */
const systemPoolView = (pool: ManagedClusterAgentPoolProfile | SdkAgentPool, wanted: SystemPoolProps) =>
  JSON.stringify({
    scale: observedScale(pool),
    upgrade: upgradeView(pool, wanted.upgradeSettings),
    labels: labelsView(pool, wanted.nodeLabels),
    taints: taintsView(pool, wanted.nodeTaints),
  });

const wantedSystemPool = (wanted: SystemPoolProps) => ({
  ...poolScale(wanted),
  ...(wanted.upgradeSettings !== undefined ? { upgradeSettings: wanted.upgradeSettings } : {}),
  ...(wanted.nodeLabels !== undefined ? { nodeLabels: wanted.nodeLabels } : {}),
  ...(wanted.nodeTaints !== undefined ? { nodeTaints: wanted.nodeTaints } : {}),
});

const networkProfile = (network: ClusterNetworkProps | undefined): SdkManagedCluster["networkProfile"] => {
  const plugin = network?.plugin ?? "azure";
  const outbound = featurePatch({ network }).networkProfile;
  const pluginMode = plugin === "azure" ? (network?.pluginMode ?? "overlay") : undefined;
  const dataplane = network?.dataplane ?? (plugin === "azure" && pluginMode === "overlay" ? "cilium" : undefined);
  return {
    networkPlugin: plugin,
    networkPluginMode: pluginMode,
    networkDataplane: dataplane,
    networkPolicy: network?.policy ?? (dataplane === "cilium" ? "cilium" : undefined),
    podCidr: network?.podCidr,
    serviceCidr: network?.serviceCidr,
    dnsServiceIP: network?.dnsServiceIP,
    outboundType: network?.outboundType ?? "loadBalancer",
    ...outbound,
  };
};

/** The cluster-level settings this resource updates in place, normalized for comparison. */
export const clusterView = (
  c: Omit<SdkManagedCluster, "location">,
  news: Omit<ManagedClusterProps, "resourceGroup">,
) =>
  JSON.stringify({
    tier: c.sku?.tier ?? "Free",
    // Unpinned settings are left as they are.
    version: news.kubernetesVersion === undefined ? null : (c.kubernetesVersion ?? null),
    oidc: c.oidcIssuerProfile?.enabled ?? false,
    workloadIdentity: c.securityProfile?.workloadIdentity?.enabled ?? false,
    upgrade: c.autoUpgradeProfile?.upgradeChannel ?? "none",
    nodeOS: c.autoUpgradeProfile?.nodeOSUpgradeChannel ?? "NodeImage",
    ranges: [...(c.apiServerAccessProfile?.authorizedIPRanges ?? [])].sort(),
    // Entra can't be turned off, so it is only compared when requested.
    entra: news.entra !== undefined && c.aadProfile?.managed
      ? { groups: [...(c.aadProfile.adminGroupObjectIDs ?? [])].sort(), rbac: c.aadProfile.enableAzureRbac ?? false }
      : null,
    disableLocalAccounts: c.disableLocalAccounts ?? false,
    features: featureView(c, news),
  });

const desiredCluster = (
  news: ManagedClusterProps,
  name: string,
  current?: Omit<SdkManagedCluster, "location">,
): Omit<SdkManagedCluster, "location"> => {
  const workloadIdentity = news.workloadIdentity ?? true;
  const features = featurePatch(news, current);
  return {
    ...features,
    sku: { name: "Base", tier: news.tier ?? "Free" },
    kubernetesVersion: news.kubernetesVersion,
    oidcIssuerProfile: { enabled: workloadIdentity },
    securityProfile: { ...features.securityProfile, workloadIdentity: { enabled: workloadIdentity } },
    autoUpgradeProfile: {
      upgradeChannel: news.autoUpgrade?.channel ?? "patch",
      nodeOSUpgradeChannel: news.autoUpgrade?.nodeOS ?? "NodeImage",
    },
    apiServerAccessProfile: {
      ...features.apiServerAccessProfile,
      authorizedIPRanges: news.authorizedIpRanges ?? [],
      ...(news.privateCluster !== undefined ? { enablePrivateCluster: news.privateCluster } : {}),
      ...(news.privateDnsZone !== undefined ? { privateDNSZone: news.privateDnsZone } : {}),
    },
    aadProfile: news.entra
      ? {
          managed: true,
          enableAzureRbac: news.entra.azureRbac ?? true,
          adminGroupObjectIDs: news.entra.adminGroupObjectIds ?? [],
        }
      : undefined,
    disableLocalAccounts: news.disableLocalAccounts ?? false,
    dnsPrefix: news.dnsPrefix ?? name.replace(/[^a-zA-Z0-9-]/g, "").slice(0, 40).replace(/-+$/, ""),
  };
};

const toAttrs = (
  resourceGroup: string,
  name: string,
  cluster: SdkManagedCluster,
  kubeConfig: Redacted.Redacted<string>,
): ManagedClusterAttributes => {
  const kubelet = cluster.identityProfile?.kubeletidentity;
  return {
    name,
    clusterName: name,
    clusterId: cluster.id!,
    resourceGroup,
    location: cluster.location ?? "",
    fqdn: cluster.privateFqdn ?? cluster.fqdn,
    kubernetesVersion: cluster.currentKubernetesVersion ?? cluster.kubernetesVersion,
    oidcIssuerUrl: cluster.oidcIssuerProfile?.issuerURL ?? "",
    nodeResourceGroup: cluster.nodeResourceGroup,
    principalId: cluster.identity?.principalId ?? "",
    kubeletIdentity: {
      objectId: kubelet?.objectId ?? "",
      clientId: kubelet?.clientId ?? "",
      resourceId: kubelet?.resourceId ?? "",
    },
    kubeConfig,
    addonIdentities: addonIdentities(cluster),
    tags: userTags(cluster.tags),
  };
};

export const ManagedClusterProvider = () =>
  Provider.succeed(ManagedCluster, {
    // Fixed for the cluster's lifetime: settings that would change them replace it.
    stables: [
      "name",
      "clusterName",
      "clusterId",
      "resourceGroup",
      "location",
      "nodeResourceGroup",
      "fqdn",
      "principalId",
      "kubeletIdentity",
    ],

    diff: Effect.fn(function* ({ news, olds, output }) {
      const replace = armDiff(news, output, olds, [
        "dnsPrefix",
        "identityId",
        "kubeletIdentityId",
        "privateCluster",
        "privateDnsZone",
        "nodeResourceGroup",
      ]);
      if (replace !== undefined || output === undefined) return replace;
      // Networking is fixed, except the outbound and ACNS settings.
      const fixedNetwork = (n: ClusterNetworkProps | undefined) => {
        const { loadBalancer: _lb, natGateway: _nat, advancedNetworking: _acns, ...rest } = n ?? {};
        return JSON.stringify(rest);
      };
      const newNetwork = (news as { network?: unknown }).network;
      if (newNetwork !== undefined && !isResolved(newNetwork)) return { action: "replace", deleteFirst: false } as const;
      if (fixedNetwork(newNetwork as ClusterNetworkProps | undefined) !== fixedNetwork(olds?.network))
        return { action: "replace", deleteFirst: typeof (news as { name?: unknown }).name === "string" } as const;
      // The system pool's shape is fixed: only its scale changes in place.
      const shape = (p: SystemPoolProps | undefined) =>
        JSON.stringify([
          p?.name ?? "system",
          p?.vmSize,
          p?.zones,
          p?.osSKU,
          p?.vnetSubnetId,
          p?.maxPods,
          p?.osDiskSizeGB,
          p?.osDiskType,
          p?.podSubnetId,
          p?.enableEncryptionAtHost,
        ]);
      const n = news as { systemPool?: SystemPoolProps; name?: unknown };
      if (shape(n.systemPool) !== shape(olds?.systemPool))
        return { action: "replace", deleteFirst: typeof n.name === "string" } as const;
      return undefined;
    }),

    list: () =>
      listOwned("Microsoft.ContainerService/managedClusters", (r) =>
        Effect.gen(function* () {
          const observed = yield* getCluster(r.resourceGroup, r.name);
          if (observed === undefined) return undefined;
          return toAttrs(r.resourceGroup, r.name, observed, yield* getKubeConfig(r.resourceGroup, r.name));
        }),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* clusterName(id, olds.name));
      const observed = yield* getCluster(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed, yield* getKubeConfig(resourceGroup, name));
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.ContainerService");
      const client = yield* containerServiceClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* clusterName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const desired = desiredCluster(news, name);
      const poolName = systemPoolName(news);
      const wantedPool = news.systemPool ?? {};
      const scale = poolScale(wantedPool);

      let observed = yield* getCluster(resourceGroup, name);
      if (observed === undefined) {
        const location = yield* resolveLocation(resourceGroup, news.location, output?.location);
        const pool = news.systemPool ?? {};
        observed = yield* azure("managedClusters.createOrUpdate", () =>
          client.managedClusters.createOrUpdate(resourceGroup, name, {
            location,
            tags,
            ...desired,
            identity: news.identityId
              ? { type: "UserAssigned", userAssignedIdentities: { [news.identityId]: {} } }
              : { type: "SystemAssigned" },
            ...(news.kubeletIdentityId !== undefined
              ? { identityProfile: { kubeletidentity: { resourceId: news.kubeletIdentityId } } }
              : {}),
            networkProfile: networkProfile(news.network),
            nodeResourceGroup: news.nodeResourceGroup ?? nodeResourceGroupName(resourceGroup, name, location),
            agentPoolProfiles: [
              {
                name: poolName,
                mode: "System",
                type: "VirtualMachineScaleSets",
                vmSize: pool.vmSize ?? "Standard_D2s_v5",
                osType: "Linux",
                osSKU: pool.osSKU,
                availabilityZones: pool.zones,
                vnetSubnetID: pool.vnetSubnetId,
                maxPods: pool.maxPods,
                osDiskSizeGB: pool.osDiskSizeGB,
                osDiskType: pool.osDiskType,
                podSubnetID: pool.podSubnetId,
                enableEncryptionAtHost: pool.enableEncryptionAtHost,
                ...wantedSystemPool(pool),
                // An autoscaling pool starts at its minimum.
                ...(scale.enableAutoScaling ? { count: scale.minCount } : {}),
              },
            ],
          }),
        );
      } else {
        if (clusterView(observed, news) !== clusterView(desired, news)) {
          // A PUT of the observed cluster with the managed settings changed.
          // Node pools are sent as observed, so pools managed elsewhere stay.
          // Each attempt re-reads the cluster: a retry after "another
          // operation is in progress" must not resend node pools as they were
          // before that operation (it would undo a concurrent pool update).
          const initial = observed;
          observed = yield* Effect.gen(function* () {
            const current = (yield* getCluster(resourceGroup, name)) ?? initial;
            const update = desiredCluster(news, name, current);
            return yield* azure("managedClusters.createOrUpdate", () =>
              client.managedClusters.createOrUpdate(resourceGroup, name, {
                ...current,
                ...update,
                tags,
                kubernetesVersion: news.kubernetesVersion ?? current.kubernetesVersion,
                dnsPrefix: current.dnsPrefix,
                apiServerAccessProfile: { ...current.apiServerAccessProfile, ...update.apiServerAccessProfile },
                securityProfile: { ...current.securityProfile, ...update.securityProfile },
                aadProfile: update.aadProfile ?? current.aadProfile,
              }),
            );
          }).pipe(retryBusy);
        } else if (tagsDiffer(observed.tags, tags)) {
          observed = yield* azure("managedClusters.updateTags", () =>
            client.managedClusters.updateTags(resourceGroup, name, { tags }),
          ).pipe(retryBusy);
        }

        // System pool scale, upgrade settings, labels and taints, through the agent pool API.
        const pool = observed.agentPoolProfiles?.find((p) => p.name === poolName);
        const wanted = wantedSystemPool(wantedPool);
        if (pool !== undefined && systemPoolView(pool, wantedPool) !== systemPoolView(wanted, wantedPool)) {
          const { type, name: _name, ...rest } = pool;
          yield* azure("agentPools.createOrUpdate", () =>
            client.agentPools.createOrUpdate(resourceGroup, name, poolName, {
              ...rest,
              typePropertiesType: type,
              ...wanted,
              upgradeSettings: { ...rest.upgradeSettings, ...wanted.upgradeSettings },
              count: scale.enableAutoScaling ? pool.count : scale.count,
            }),
          ).pipe(retryBusy);
          observed = (yield* getCluster(resourceGroup, name)) ?? observed;
        }
      }
      return toAttrs(resourceGroup, name, observed, yield* getKubeConfig(resourceGroup, name));
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* containerServiceClient;
      yield* ignoreNotFound(
        azure("managedClusters.delete", () => client.managedClusters.delete(output.resourceGroup, output.name)),
      ).pipe(retryBusy);
    }),
  });
