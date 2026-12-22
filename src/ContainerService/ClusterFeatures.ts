/**
 * Optional AKS cluster features (add-ons, monitoring, security, autoscaling,
 * service mesh, outbound networking) and how they map onto the managed
 * cluster's ARM profiles.
 *
 * Every feature follows one rule: a feature that is left unset is left as it
 * is in Azure, so a cluster whose add-ons are managed elsewhere (the portal,
 * `az aks enable-addons`, Azure Policy) is never fought over. Set a feature
 * to `false` to turn it off.
 */
import type {
  ManagedCluster as SdkManagedCluster,
  ManagedClusterAddonProfile,
  ManagedClusterPropertiesAutoScalerProfile,
} from "@azure/arm-containerservice";

export interface ContainerInsightsProps {
  /** ARM ID of the Log Analytics workspace that receives container logs. */
  logAnalyticsWorkspaceId: string;
  /**
   * Authenticate the agent with its managed identity instead of the
   * workspace key. Data then flows once a data collection rule for the
   * `Microsoft-ContainerInsights-Group-Default` stream is associated with the
   * cluster (`Azure.Monitor.DataCollectionRule` and
   * `Azure.Monitor.DataCollectionRuleAssociation`).
   * @default true
   */
  managedIdentityAuth?: boolean;
}

export interface ManagedPrometheusProps {
  /** Extra Kubernetes labels kube-state-metrics exports, e.g. `"namespaces=[team],pods=[app]"`. */
  metricLabelsAllowlist?: string;
  /** Extra Kubernetes annotations kube-state-metrics exports. */
  metricAnnotationsAllowlist?: string;
}

export interface KeyVaultSecretsProviderProps {
  /** Poll Key Vault and update mounted secrets when they change. @default false */
  rotation?: boolean;
  /** How often to poll when `rotation` is on. @default "2m" */
  rotationPollInterval?: string;
}

export interface ApplicationRoutingProps {
  /** ARM IDs of Azure DNS zones the add-on manages records in (grant its identity DNS Zone Contributor). */
  dnsZoneIds?: string[];
  /** The default NGINX ingress controller the add-on creates. @default "AnnotationControlled" */
  defaultNginx?: "AnnotationControlled" | "External" | "Internal" | "None";
}

export interface ServiceMeshProps {
  /** Istio control plane revisions, e.g. `["asm-1-26"]`. Two revisions during a canary upgrade. */
  revisions: string[];
  /** Deploy the external (internet-facing) ingress gateway. @default false */
  externalIngressGateway?: boolean;
  /** Deploy the internal ingress gateway. @default false */
  internalIngressGateway?: boolean;
}

export interface KmsProps {
  /** Versioned key identifier (`https://<vault>.vault.azure.net/keys/<name>/<version>`). */
  keyId: string;
  /** `Private` requires `keyVaultResourceId`. @default "Public" */
  keyVaultNetworkAccess?: "Public" | "Private";
  /** ARM ID of the vault, for private vaults. */
  keyVaultResourceId?: string;
}

export interface DefenderProps {
  /** ARM ID of the Log Analytics workspace Defender writes to. */
  logAnalyticsWorkspaceId: string;
}

export interface ImageCleanerProps {
  /** Hours between scans for unused images. @default 168 */
  intervalHours?: number;
}

export interface StorageDriversProps {
  /** Azure Disk CSI driver. Azure's default: on. */
  disk?: boolean;
  /** Azure Files CSI driver. Azure's default: on. */
  file?: boolean;
  /** Azure Blob CSI driver. Azure's default: off. */
  blob?: boolean;
  /** CSI snapshot controller. Azure's default: on. */
  snapshotController?: boolean;
}

export interface LoadBalancerProps {
  /** Number of AKS-managed outbound public IPs (1-100). */
  managedOutboundIPs?: number;
  /** ARM IDs of your own outbound public IPs (instead of managed ones). */
  outboundIpIds?: string[];
  /** ARM IDs of your own outbound public IP prefixes. */
  outboundIpPrefixIds?: string[];
  /** SNAT ports per node (0: Azure's dynamic allocation). */
  allocatedOutboundPorts?: number;
  /** Outbound flow idle timeout, 4-120 minutes. */
  idleTimeoutInMinutes?: number;
}

export interface NatGatewayProps {
  /** Number of managed outbound public IPs (1-16), with `outboundType: "managedNATGateway"`. */
  managedOutboundIPs?: number;
  /** Idle timeout, 4-120 minutes. */
  idleTimeoutInMinutes?: number;
}

export interface AdvancedNetworkingProps {
  /** Network flow logs and metrics (Container Network Observability). @default true */
  observability?: boolean;
  /** FQDN filtering and L7 policies (Cilium dataplane only). @default false */
  security?: boolean;
}

/** Cluster autoscaler settings. Values are passed to AKS as given. */
export type AutoscalerProfileProps = Partial<ManagedClusterPropertiesAutoScalerProfile>;

export interface ClusterFeatureProps {
  /** Container Insights (the monitoring add-on). */
  containerInsights?: ContainerInsightsProps | false;
  /**
   * Azure Monitor managed Prometheus metrics. Metrics reach an
   * `Azure.Monitor.AzureMonitorWorkspace` through a data collection rule
   * associated with the cluster.
   */
  managedPrometheus?: ManagedPrometheusProps | boolean;
  /** Secrets Store CSI driver for Key Vault. Grant `addonIdentities.keyVaultSecretsProvider` access to vaults. */
  keyVaultSecretsProvider?: KeyVaultSecretsProviderProps | boolean;
  /** Azure Policy (Gatekeeper) add-on. */
  azurePolicy?: boolean;
  /** Application routing: managed NGINX ingress, with optional Azure DNS integration. */
  applicationRouting?: ApplicationRoutingProps | boolean;
  /** Istio-based service mesh add-on. */
  serviceMesh?: ServiceMeshProps | false;
  /** Image cleaner: removes unused, vulnerable images from nodes. */
  imageCleaner?: ImageCleanerProps | boolean;
  /** Per-namespace cost breakdown in Cost Management. Needs the Standard or Premium tier. */
  costAnalysis?: boolean;
  /**
   * Encrypt Kubernetes secrets in etcd with a Key Vault key (KMS v2). Needs a
   * user-assigned control plane identity (`identityId`) allowed to encrypt
   * and decrypt with the key.
   */
  kms?: KmsProps | false;
  /** Microsoft Defender for Containers sensor. Billed per vCore. */
  defender?: DefenderProps | false;
  /** KEDA event-driven autoscaling add-on. */
  keda?: boolean;
  /** Vertical Pod Autoscaler add-on. */
  verticalPodAutoscaler?: boolean;
  /** CSI storage drivers. */
  storageDrivers?: StorageDriversProps;
  /** Cluster autoscaler profile, e.g. `{ scaleDownUnneededTime: "5m", expander: "least-waste" }`. */
  autoscalerProfile?: AutoscalerProfileProps;
  /**
   * Node auto-provisioning (Karpenter): `Auto` lets AKS create nodes to fit
   * pending pods. Needs Azure CNI overlay with the Cilium dataplane.
   */
  nodeProvisioning?: "Auto" | "Manual";
  /** Kubernetes AI toolchain operator (KAITO). */
  aiToolchainOperator?: boolean;
  /** `AKSLongTermSupport` needs the Premium tier. */
  supportPlan?: "KubernetesOfficial" | "AKSLongTermSupport";
  /** `ReadOnly` blocks changes to the node resource group except through AKS. */
  nodeResourceGroupLockdown?: "ReadOnly" | "Unrestricted";
  /** Turn off `az aks command invoke`. */
  disableRunCommand?: boolean;
  /** SSH public key for the nodes' `azureuser` account. */
  sshPublicKey?: string;
}

/** Identity of an add-on, to grant it access to other resources. */
export interface AddonIdentity {
  clientId: string;
  objectId: string;
  resourceId: string;
}

/** AKS's add-on keys. */
const ADDON = {
  containerInsights: "omsagent",
  keyVaultSecretsProvider: "azureKeyvaultSecretsProvider",
  azurePolicy: "azurepolicy",
} as const;

type Cluster = Omit<SdkManagedCluster, "location">;

const lower = (s: string | undefined) => (s ?? "").toLowerCase();

const addon = (c: Cluster, key: string): ManagedClusterAddonProfile | undefined => {
  const entry = Object.entries(c.addonProfiles ?? {}).find(([k]) => k.toLowerCase() === key.toLowerCase());
  return entry?.[1];
};

const configValue = (profile: ManagedClusterAddonProfile | undefined, key: string) =>
  Object.entries(profile?.config ?? {}).find(([k]) => k.toLowerCase() === key.toLowerCase())?.[1];

const asObject = <T extends object>(value: T | boolean | undefined): T | undefined =>
  value === undefined || value === false ? undefined : value === true ? ({} as T) : value;

/**
 * The settings of the features `news` sets, normalized for comparison.
 * Unset features are left out, so they never cause an update.
 */
export const featureView = (c: Cluster, news: ClusterFeatureProps & { network?: { loadBalancer?: LoadBalancerProps; natGateway?: NatGatewayProps; advancedNetworking?: AdvancedNetworkingProps | false } }) => {
  const view: Record<string, unknown> = {};
  if (news.containerInsights !== undefined) {
    const p = addon(c, ADDON.containerInsights);
    view.containerInsights = p?.enabled
      ? {
          workspace: lower(configValue(p, "logAnalyticsWorkspaceResourceID")),
          aad: lower(configValue(p, "useAADAuth")) === "true",
        }
      : false;
  }
  if (news.managedPrometheus !== undefined) {
    const m = c.azureMonitorProfile?.metrics;
    view.managedPrometheus = m?.enabled
      ? {
          labels: m.kubeStateMetrics?.metricLabelsAllowlist ?? "",
          annotations: m.kubeStateMetrics?.metricAnnotationsAllowList ?? "",
        }
      : false;
  }
  if (news.keyVaultSecretsProvider !== undefined) {
    const p = addon(c, ADDON.keyVaultSecretsProvider);
    view.keyVaultSecretsProvider = p?.enabled
      ? {
          rotation: lower(configValue(p, "enableSecretRotation")) === "true",
          interval: configValue(p, "rotationPollInterval") ?? "2m",
        }
      : false;
  }
  if (news.azurePolicy !== undefined) view.azurePolicy = addon(c, ADDON.azurePolicy)?.enabled ?? false;
  if (news.applicationRouting !== undefined) {
    const r = c.ingressProfile?.webAppRouting;
    view.applicationRouting = r?.enabled
      ? {
          zones: (r.dnsZoneResourceIds ?? []).map(lower).sort(),
          nginx: r.nginx?.defaultIngressControllerType ?? "AnnotationControlled",
        }
      : false;
  }
  if (news.serviceMesh !== undefined) {
    const mesh = c.serviceMeshProfile;
    const gateway = (mode: string) =>
      mesh?.istio?.components?.ingressGateways?.find((g) => g.mode === mode)?.enabled ?? false;
    view.serviceMesh =
      mesh?.mode === "Istio"
        ? {
            revisions: [...(mesh.istio?.revisions ?? [])].sort(),
            external: gateway("External"),
            internal: gateway("Internal"),
          }
        : false;
  }
  if (news.imageCleaner !== undefined) {
    const i = c.securityProfile?.imageCleaner;
    view.imageCleaner = i?.enabled ? { hours: i.intervalHours ?? 168 } : false;
  }
  if (news.costAnalysis !== undefined) view.costAnalysis = c.metricsProfile?.costAnalysis?.enabled ?? false;
  if (news.kms !== undefined) {
    const k = c.securityProfile?.azureKeyVaultKms;
    view.kms = k?.enabled
      ? { keyId: k.keyId, access: k.keyVaultNetworkAccess ?? "Public", vault: lower(k.keyVaultResourceId) }
      : false;
  }
  if (news.defender !== undefined) {
    const d = c.securityProfile?.defender;
    view.defender = d?.securityMonitoring?.enabled ? { workspace: lower(d.logAnalyticsWorkspaceResourceId) } : false;
  }
  if (news.keda !== undefined) view.keda = c.workloadAutoScalerProfile?.keda?.enabled ?? false;
  if (news.verticalPodAutoscaler !== undefined)
    view.vpa = c.workloadAutoScalerProfile?.verticalPodAutoscaler?.enabled ?? false;
  if (news.storageDrivers !== undefined) {
    const s = c.storageProfile;
    const d = news.storageDrivers;
    view.storage = {
      ...(d.disk !== undefined ? { disk: s?.diskCSIDriver?.enabled ?? true } : {}),
      ...(d.file !== undefined ? { file: s?.fileCSIDriver?.enabled ?? true } : {}),
      ...(d.blob !== undefined ? { blob: s?.blobCSIDriver?.enabled ?? false } : {}),
      ...(d.snapshotController !== undefined ? { snapshot: s?.snapshotController?.enabled ?? true } : {}),
    };
  }
  if (news.autoscalerProfile !== undefined) {
    const observed = (c.autoScalerProfile ?? {}) as Record<string, unknown>;
    view.autoscaler = Object.fromEntries(
      Object.keys(news.autoscalerProfile)
        .sort()
        .map((k) => [k, observed[k] === undefined ? null : String(observed[k])]),
    );
  }
  if (news.nodeProvisioning !== undefined) view.nodeProvisioning = c.nodeProvisioningProfile?.mode ?? "Manual";
  if (news.aiToolchainOperator !== undefined)
    view.kaito = c.aiToolchainOperatorProfile?.enabled ?? false;
  if (news.supportPlan !== undefined) view.supportPlan = c.supportPlan ?? "KubernetesOfficial";
  if (news.nodeResourceGroupLockdown !== undefined)
    view.lockdown = c.nodeResourceGroupProfile?.restrictionLevel ?? "Unrestricted";
  if (news.disableRunCommand !== undefined)
    view.disableRunCommand = c.apiServerAccessProfile?.disableRunCommand ?? false;
  if (news.sshPublicKey !== undefined)
    view.ssh = (c.linuxProfile?.ssh?.publicKeys?.[0]?.keyData ?? "").trim();

  const lb = news.network?.loadBalancer;
  if (lb !== undefined) {
    const p = c.networkProfile?.loadBalancerProfile;
    view.loadBalancer = {
      ...(lb.managedOutboundIPs !== undefined ? { managed: p?.managedOutboundIPs?.count ?? null } : {}),
      ...(lb.outboundIpIds !== undefined ? { ips: (p?.outboundIPs?.publicIPs ?? []).map((r) => lower(r.id)).sort() } : {}),
      ...(lb.outboundIpPrefixIds !== undefined
        ? { prefixes: (p?.outboundIPPrefixes?.publicIPPrefixes ?? []).map((r) => lower(r.id)).sort() }
        : {}),
      ...(lb.allocatedOutboundPorts !== undefined ? { ports: p?.allocatedOutboundPorts ?? 0 } : {}),
      ...(lb.idleTimeoutInMinutes !== undefined ? { idle: p?.idleTimeoutInMinutes ?? 30 } : {}),
    };
  }
  const nat = news.network?.natGateway;
  if (nat !== undefined) {
    const p = c.networkProfile?.natGatewayProfile;
    view.natGateway = {
      ...(nat.managedOutboundIPs !== undefined ? { managed: p?.managedOutboundIPProfile?.count ?? 1 } : {}),
      ...(nat.idleTimeoutInMinutes !== undefined ? { idle: p?.idleTimeoutInMinutes ?? 4 } : {}),
    };
  }
  const acns = news.network?.advancedNetworking;
  if (acns !== undefined) {
    const a = c.networkProfile?.advancedNetworking;
    view.advancedNetworking = a?.enabled
      ? { observability: a.observability?.enabled ?? false, security: a.security?.enabled ?? false }
      : false;
  }
  return view;
};

type FeatureNews = Parameters<typeof featureView>[1];

/**
 * The cluster profiles for the features `news` sets, merged over `current`
 * (the observed cluster, on updates), so settings this resource doesn't
 * manage are sent back unchanged.
 */
export const featurePatch = (news: FeatureNews, current: Cluster = {}): Cluster => {
  const patch: Cluster = {};
  const addons: Record<string, ManagedClusterAddonProfile> = {};
  const setAddon = (key: string, profile: ManagedClusterAddonProfile) => {
    // Keep AKS's own casing of an existing add-on key.
    const existing = Object.keys(current.addonProfiles ?? {}).find((k) => k.toLowerCase() === key.toLowerCase());
    addons[existing ?? key] = profile;
  };

  if (news.containerInsights !== undefined) {
    const ci = news.containerInsights;
    setAddon(
      ADDON.containerInsights,
      ci === false
        ? { enabled: false }
        : {
            enabled: true,
            config: {
              logAnalyticsWorkspaceResourceID: ci.logAnalyticsWorkspaceId,
              useAADAuth: String(ci.managedIdentityAuth ?? true),
            },
          },
    );
  }
  const kv = news.keyVaultSecretsProvider;
  if (kv !== undefined) {
    const p = asObject(kv);
    setAddon(
      ADDON.keyVaultSecretsProvider,
      p === undefined
        ? { enabled: false }
        : {
            enabled: true,
            config: {
              enableSecretRotation: String(p.rotation ?? false),
              rotationPollInterval: p.rotationPollInterval ?? "2m",
            },
          },
    );
  }
  if (news.azurePolicy !== undefined) setAddon(ADDON.azurePolicy, { enabled: news.azurePolicy });
  if (Object.keys(addons).length > 0) patch.addonProfiles = { ...current.addonProfiles, ...addons };

  if (news.managedPrometheus !== undefined) {
    const p = asObject(news.managedPrometheus);
    patch.azureMonitorProfile = {
      ...current.azureMonitorProfile,
      metrics:
        p === undefined
          ? { enabled: false }
          : {
              enabled: true,
              kubeStateMetrics: {
                metricLabelsAllowlist: p.metricLabelsAllowlist ?? "",
                metricAnnotationsAllowList: p.metricAnnotationsAllowlist ?? "",
              },
            },
    };
  }

  if (news.applicationRouting !== undefined) {
    const p = asObject(news.applicationRouting);
    patch.ingressProfile = {
      ...current.ingressProfile,
      webAppRouting:
        p === undefined
          ? { enabled: false }
          : {
              enabled: true,
              dnsZoneResourceIds: p.dnsZoneIds ?? [],
              ...(p.defaultNginx !== undefined ? { nginx: { defaultIngressControllerType: p.defaultNginx } } : {}),
            },
    };
  }

  if (news.serviceMesh !== undefined) {
    const m = news.serviceMesh;
    patch.serviceMeshProfile =
      m === false
        ? { mode: "Disabled" }
        : {
            mode: "Istio",
            istio: {
              ...current.serviceMeshProfile?.istio,
              revisions: m.revisions,
              components: {
                ...current.serviceMeshProfile?.istio?.components,
                ingressGateways: [
                  { mode: "External", enabled: m.externalIngressGateway ?? false },
                  { mode: "Internal", enabled: m.internalIngressGateway ?? false },
                ],
              },
            },
          };
  }

  const security = { ...current.securityProfile };
  let securityChanged = false;
  if (news.imageCleaner !== undefined) {
    const p = asObject(news.imageCleaner);
    security.imageCleaner = p === undefined ? { enabled: false } : { enabled: true, intervalHours: p.intervalHours ?? 168 };
    securityChanged = true;
  }
  if (news.kms !== undefined) {
    const k = news.kms;
    security.azureKeyVaultKms =
      k === false
        ? { enabled: false }
        : {
            enabled: true,
            keyId: k.keyId,
            keyVaultNetworkAccess: k.keyVaultNetworkAccess ?? "Public",
            ...(k.keyVaultResourceId !== undefined ? { keyVaultResourceId: k.keyVaultResourceId } : {}),
          };
    securityChanged = true;
  }
  if (news.defender !== undefined) {
    const d = news.defender;
    security.defender =
      d === false
        ? { ...security.defender, securityMonitoring: { enabled: false } }
        : { logAnalyticsWorkspaceResourceId: d.logAnalyticsWorkspaceId, securityMonitoring: { enabled: true } };
    securityChanged = true;
  }
  if (securityChanged) patch.securityProfile = security;

  if (news.costAnalysis !== undefined)
    patch.metricsProfile = { ...current.metricsProfile, costAnalysis: { enabled: news.costAnalysis } };

  if (news.keda !== undefined || news.verticalPodAutoscaler !== undefined) {
    patch.workloadAutoScalerProfile = {
      ...current.workloadAutoScalerProfile,
      ...(news.keda !== undefined ? { keda: { enabled: news.keda } } : {}),
      ...(news.verticalPodAutoscaler !== undefined
        ? { verticalPodAutoscaler: { enabled: news.verticalPodAutoscaler } }
        : {}),
    };
  }

  const drivers = news.storageDrivers;
  if (drivers !== undefined) {
    patch.storageProfile = {
      ...current.storageProfile,
      ...(drivers.disk !== undefined ? { diskCSIDriver: { enabled: drivers.disk } } : {}),
      ...(drivers.file !== undefined ? { fileCSIDriver: { enabled: drivers.file } } : {}),
      ...(drivers.blob !== undefined ? { blobCSIDriver: { enabled: drivers.blob } } : {}),
      ...(drivers.snapshotController !== undefined ? { snapshotController: { enabled: drivers.snapshotController } } : {}),
    };
  }

  if (news.autoscalerProfile !== undefined)
    patch.autoScalerProfile = { ...current.autoScalerProfile, ...news.autoscalerProfile };
  if (news.nodeProvisioning !== undefined)
    patch.nodeProvisioningProfile = { ...current.nodeProvisioningProfile, mode: news.nodeProvisioning };
  if (news.aiToolchainOperator !== undefined)
    patch.aiToolchainOperatorProfile = { enabled: news.aiToolchainOperator };
  if (news.supportPlan !== undefined) patch.supportPlan = news.supportPlan;
  if (news.nodeResourceGroupLockdown !== undefined)
    patch.nodeResourceGroupProfile = { restrictionLevel: news.nodeResourceGroupLockdown };
  if (news.disableRunCommand !== undefined)
    patch.apiServerAccessProfile = { ...current.apiServerAccessProfile, disableRunCommand: news.disableRunCommand };
  if (news.sshPublicKey !== undefined)
    patch.linuxProfile = {
      adminUsername: current.linuxProfile?.adminUsername ?? "azureuser",
      ssh: { publicKeys: [{ keyData: news.sshPublicKey }] },
    };

  const network = news.network;
  if (network?.loadBalancer !== undefined || network?.natGateway !== undefined || network?.advancedNetworking !== undefined) {
    const np = { ...current.networkProfile };
    const lb = network.loadBalancer;
    if (lb !== undefined) {
      const ownIps = lb.outboundIpIds !== undefined || lb.outboundIpPrefixIds !== undefined;
      const { managedOutboundIPs, outboundIPs, outboundIPPrefixes, effectiveOutboundIPs: _effective, ...rest } =
        np.loadBalancerProfile ?? {};
      np.loadBalancerProfile = {
        ...rest,
        // Managed IPs and your own IPs are mutually exclusive.
        ...(ownIps
          ? {}
          : { managedOutboundIPs: lb.managedOutboundIPs !== undefined ? { count: lb.managedOutboundIPs } : managedOutboundIPs }),
        ...(lb.outboundIpIds !== undefined
          ? { outboundIPs: { publicIPs: lb.outboundIpIds.map((id) => ({ id })) } }
          : ownIps
            ? { outboundIPs }
            : {}),
        ...(lb.outboundIpPrefixIds !== undefined
          ? { outboundIPPrefixes: { publicIPPrefixes: lb.outboundIpPrefixIds.map((id) => ({ id })) } }
          : ownIps
            ? { outboundIPPrefixes }
            : {}),
        ...(lb.allocatedOutboundPorts !== undefined ? { allocatedOutboundPorts: lb.allocatedOutboundPorts } : {}),
        ...(lb.idleTimeoutInMinutes !== undefined ? { idleTimeoutInMinutes: lb.idleTimeoutInMinutes } : {}),
      };
    }
    const nat = network.natGateway;
    if (nat !== undefined) {
      const { effectiveOutboundIPs: _effective, ...rest } = np.natGatewayProfile ?? {};
      np.natGatewayProfile = {
        ...rest,
        ...(nat.managedOutboundIPs !== undefined ? { managedOutboundIPProfile: { count: nat.managedOutboundIPs } } : {}),
        ...(nat.idleTimeoutInMinutes !== undefined ? { idleTimeoutInMinutes: nat.idleTimeoutInMinutes } : {}),
      };
    }
    const acns = network.advancedNetworking;
    if (acns !== undefined) {
      np.advancedNetworking =
        acns === false
          ? { enabled: false }
          : {
              ...np.advancedNetworking,
              enabled: true,
              observability: { enabled: acns.observability ?? true },
              security: { ...np.advancedNetworking?.security, enabled: acns.security ?? false },
            };
    }
    patch.networkProfile = np;
  }
  return patch;
};

/** Identities AKS creates for add-ons, keyed by this package's feature names. */
export const addonIdentities = (c: SdkManagedCluster): Record<string, AddonIdentity> => {
  const out: Record<string, AddonIdentity> = {};
  const add = (name: string, identity: { clientId?: string; objectId?: string; resourceId?: string } | undefined) => {
    if (identity?.objectId) {
      out[name] = { clientId: identity.clientId ?? "", objectId: identity.objectId, resourceId: identity.resourceId ?? "" };
    }
  };
  for (const [feature, key] of Object.entries(ADDON)) {
    const p = addon(c, key);
    if (p?.enabled) add(feature, p.identity);
  }
  if (c.ingressProfile?.webAppRouting?.enabled) add("applicationRouting", c.ingressProfile.webAppRouting.identity);
  return out;
};
