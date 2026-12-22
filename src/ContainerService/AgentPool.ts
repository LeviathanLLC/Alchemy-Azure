import type { AgentPool as SdkAgentPool, KubeletConfig, LinuxOSConfig } from "@azure/arm-containerservice";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import {
  azure,
  desiredTags,
  hasCode,
  ignoreNotFound,
  isOwned,
  orUndefinedIfNotFound,
  physicalName,
  retryWhile,
  tagsDiffer,
  userTags,
} from "../Arm.ts";
import { armDiff } from "../internal/Diff.ts";
import type { Providers } from "../Providers.ts";
import { containerServiceClient } from "./Client.ts";
import {
  labelsView,
  observedScale,
  poolScale,
  taintsView,
  upgradeView,
  type PoolUpgradeSettings,
} from "./PoolSettings.ts";
import { isAlchemyManaged, parseArmId } from "../internal/List.ts";
import { resourcesClient } from "../Clients.ts";

export interface AgentPoolProps {
  /** Resource group of the cluster. Changing it replaces the pool. */
  resourceGroup: string;
  /** Name of the cluster. Changing it replaces the pool. */
  cluster: string;
  /**
   * Pool name: 1-12 lowercase letters and digits (6 for Windows).
   * Generated when omitted. Changing it replaces the pool.
   */
  name?: string;
  /** `System` pools can run system pods; a cluster needs at least one. @default "User" */
  mode?: "User" | "System";
  /** VM size of the nodes. Changing it replaces the pool. @default "Standard_D2s_v5" */
  vmSize?: string;
  /** Node count, when autoscaling is off. @default 1 */
  count?: number;
  /** Autoscale between `minCount` and `maxCount` nodes. Setting both enables autoscaling. */
  minCount?: number;
  maxCount?: number;
  /** Availability zones. Changing them replaces the pool. */
  zones?: string[];
  /** @default "Linux". Changing it replaces the pool. */
  osType?: "Linux" | "Windows";
  /** Changing it replaces the pool. */
  osSKU?: "Ubuntu" | "AzureLinux" | "Windows2022";
  /** ARM ID of the nodes' subnet. Changing it replaces the pool. */
  vnetSubnetId?: string;
  /** Max pods per node. Changing it replaces the pool. */
  maxPods?: number;
  /** Spot nodes are cheap and evictable. Changing it replaces the pool. @default "Regular" */
  priority?: "Regular" | "Spot";
  /** Kubernetes labels on the nodes. */
  nodeLabels?: Record<string, string>;
  /** Taints on the nodes, e.g. `"sku=gpu:NoSchedule"`. */
  nodeTaints?: string[];
  /** Kubernetes version of the nodes. @default the control plane's version, then left alone */
  orchestratorVersion?: string;
  /** How the pool is upgraded. Updated in place. */
  upgradeSettings?: PoolUpgradeSettings;
  /** What scaling down does to nodes: `Deallocate` keeps them stopped for a faster scale-up. Updated in place. @default "Delete" */
  scaleDownMode?: "Delete" | "Deallocate";
  /** Trusted launch: Secure Boot. Updated in place. */
  enableSecureBoot?: boolean;
  /** Trusted launch: virtual TPM. Updated in place. */
  enableVtpm?: boolean;
  /** Host ports nodes may open, e.g. `[{ portStart: 80, portEnd: 80, protocol: "TCP" }]`. Updated in place. */
  allowedHostPorts?: { portStart: number; portEnd: number; protocol: "TCP" | "UDP" }[];
  /** ARM IDs of application security groups for the nodes' NICs. Updated in place. */
  applicationSecurityGroupIds?: string[];
  /** OS disk size in GB. Changing it replaces the pool. */
  osDiskSizeGB?: number;
  /** `Ephemeral` keeps the OS disk on the VM's local storage. Changing it replaces the pool. */
  osDiskType?: "Managed" | "Ephemeral";
  /** Where kubelet data (emptyDir, images) lives. Changing it replaces the pool. */
  kubeletDiskType?: "OS" | "Temporary";
  /** ARM ID of a subnet for pod IPs (dynamic pod IP allocation). Changing it replaces the pool. */
  podSubnetId?: string;
  /** Give each node a public IP. Changing it replaces the pool. */
  enableNodePublicIP?: boolean;
  /** ARM ID of the public IP prefix node IPs come from. Changing it replaces the pool. */
  nodePublicIPPrefixId?: string;
  /** Max price per hour for Spot nodes, `-1` for up to the on-demand price. Changing it replaces the pool. @default -1 */
  spotMaxPrice?: number;
  /** Encrypt the nodes' disks and caches at the host. Changing it replaces the pool. */
  enableEncryptionAtHost?: boolean;
  /** FIPS 140-2 enabled node image. Changing it replaces the pool. */
  enableFips?: boolean;
  /** Allow Ultra SSD disks. Changing it replaces the pool. */
  enableUltraSSD?: boolean;
  /** Multi-instance GPU profile, e.g. `"MIG1g"`. Changing it replaces the pool. */
  gpuInstanceProfile?: "MIG1g" | "MIG2g" | "MIG3g" | "MIG4g" | "MIG7g";
  /** `None` skips AKS's GPU driver install, e.g. to use the NVIDIA GPU operator. Changing it replaces the pool. */
  gpuDriver?: "Install" | "None";
  /** `KataVmIsolation` runs pods in pod sandboxes. Changing it replaces the pool. */
  workloadRuntime?: "OCIContainer" | "WasmWasi" | "KataVmIsolation";
  /** Kubelet settings (CPU manager, image GC, sysctls allowed, pod PID limit...). Changing them replaces the pool. */
  kubeletConfig?: KubeletConfig;
  /** Linux OS settings (sysctls, transparent huge pages, swap). Changing them replaces the pool. */
  linuxOSConfig?: LinuxOSConfig;
  /** ARM ID of a proximity placement group. Changing it replaces the pool. */
  proximityPlacementGroupId?: string;
  /** ARM ID of a capacity reservation group. Changing it replaces the pool. */
  capacityReservationGroupId?: string;
  /** ARM ID of a dedicated host group. Changing it replaces the pool. */
  hostGroupId?: string;
  /** Message of the day on Linux nodes. Changing it replaces the pool. */
  messageOfTheDay?: string;
  /**
   * Evict pods regardless of their PodDisruptionBudgets when the pool is
   * deleted. Without it, a budget that can't be met (e.g. a system pod with
   * nowhere else to go) fails the delete. @default false
   */
  ignorePodDisruptionBudgetOnDelete?: boolean;
  /**
   * ARM ID of a node pool snapshot (`Azure.ContainerService.Snapshot`) to
   * create the nodes from. Only used at creation.
   */
  snapshotId?: string;
  /** Azure tags on the pool's scale set. */
  tags?: Record<string, string>;
}

export interface AgentPoolAttributes {
  /** Name of the pool. */
  name: string;
  /** ARM ID of the pool. */
  agentPoolId: string;
  /** Name of the cluster. */
  cluster: string;
  /** Resource group of the cluster. */
  resourceGroup: string;
  /** Kubernetes version of the nodes. */
  orchestratorVersion: string | undefined;
  /** User tags. */
  tags: Record<string, string>;
}

export interface AgentPool extends Resource<
  "Azure.ContainerService.AgentPool",
  AgentPoolProps,
  AgentPoolAttributes,
  never,
  Providers
> {}

/**
 * A node pool of an AKS cluster
 * (`Microsoft.ContainerService/managedClusters/agentPools`).
 *
 * ### Adding a Node Pool
 * **Example:** Autoscaling spot pool for batch jobs
 * ```typescript
 * yield* Azure.ContainerService.AgentPool("batch", {
 *   resourceGroup: cluster.resourceGroup,
 *   cluster: cluster.clusterName,
 *   vmSize: "Standard_D8s_v5",
 *   minCount: 0,
 *   maxCount: 10,
 *   priority: "Spot",
 *   nodeTaints: ["kubernetes.azure.com/scalesetpriority=spot:NoSchedule"],
 * });
 * ```
 *
 * @resource
 */
export const AgentPool = Resource<AgentPool>("Azure.ContainerService.AgentPool");

const poolName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 12, lowercase: true, alphanumeric: true, suffixLength: 6 });

const getPool = (resourceGroup: string, cluster: string, name: string) =>
  Effect.flatMap(containerServiceClient, (client) =>
    orUndefinedIfNotFound(azure("agentPools.get", () => client.agentPools.get(resourceGroup, cluster, name))),
  );

/** A cluster runs one operation at a time: retry while another is in progress. */
export const retryBusy = retryWhile(hasCode("OperationNotAllowed", "AnotherOperationInProgress", "EtagMismatch"), {
  times: 30,
  spacing: "10 seconds",
});

/** The mutable part of a pool, normalized for comparison. Settings `news` leaves unset are skipped. */
export const poolView = (
  pool: SdkAgentPool,
  news: Pick<
    AgentPoolProps,
    | "orchestratorVersion"
    | "upgradeSettings"
    | "scaleDownMode"
    | "enableSecureBoot"
    | "enableVtpm"
    | "allowedHostPorts"
    | "applicationSecurityGroupIds"
  >,
) =>
  JSON.stringify({
    mode: pool.mode ?? "User",
    scale: observedScale(pool),
    labels: labelsView(pool, {}),
    taints: taintsView(pool, []),
    version: news.orchestratorVersion === undefined ? null : (pool.orchestratorVersion ?? null),
    upgrade: upgradeView(pool, news.upgradeSettings),
    scaleDownMode: news.scaleDownMode === undefined ? null : (pool.scaleDownMode ?? "Delete"),
    secureBoot: news.enableSecureBoot === undefined ? null : (pool.securityProfile?.enableSecureBoot ?? false),
    vtpm: news.enableVtpm === undefined ? null : (pool.securityProfile?.enableVtpm ?? false),
    hostPorts:
      news.allowedHostPorts === undefined
        ? null
        : (pool.networkProfile?.allowedHostPorts ?? [])
            .map((p) => `${p.protocol}/${p.portStart}-${p.portEnd}`)
            .sort(),
    asgs:
      news.applicationSecurityGroupIds === undefined
        ? null
        : (pool.networkProfile?.applicationSecurityGroups ?? []).map((id) => id.toLowerCase()).sort(),
  });

const toAttrs = (resourceGroup: string, cluster: string, name: string, pool: SdkAgentPool): AgentPoolAttributes => ({
  name,
  agentPoolId: pool.id!,
  cluster,
  resourceGroup,
  orchestratorVersion: pool.currentOrchestratorVersion ?? pool.orchestratorVersion,
  tags: userTags(pool.tags),
});

export const AgentPoolProvider = () =>
  Provider.succeed(AgentPool, {
    stables: ["name", "agentPoolId", "cluster", "resourceGroup"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, [
        "cluster",
        "vmSize",
        "zones",
        "osType",
        "osSKU",
        "vnetSubnetId",
        "maxPods",
        "priority",
        "osDiskSizeGB",
        "osDiskType",
        "kubeletDiskType",
        "podSubnetId",
        "enableNodePublicIP",
        "nodePublicIPPrefixId",
        "spotMaxPrice",
        "enableEncryptionAtHost",
        "enableFips",
        "enableUltraSSD",
        "gpuInstanceProfile",
        "gpuDriver",
        "workloadRuntime",
        "kubeletConfig",
        "linuxOSConfig",
        "proximityPlacementGroupId",
        "capacityReservationGroupId",
        "hostGroupId",
        "messageOfTheDay",
      ]);
    }),

    // Agent pools are not ARM-tracked resources: walk every cluster's pools and
    // keep the Alchemy-tagged user pools (a system pool can't be deleted alone).
    list: () =>
      Effect.gen(function* () {
        const resources = yield* resourcesClient;
        const client = yield* containerServiceClient;
        const clusters = yield* azure("resources.list", async () => {
          const ids: string[] = [];
          for await (const r of resources.resources.list({
            filter: "resourceType eq 'Microsoft.ContainerService/managedClusters'",
          })) {
            if (r.id) ids.push(r.id);
          }
          return ids;
        });
        const perCluster = yield* Effect.forEach(
          clusters.map(parseArmId),
          (c) =>
            azure("agentPools.list", async () => {
              const pools: SdkAgentPool[] = [];
              for await (const p of client.agentPools.list(c.resourceGroup, c.name)) pools.push(p);
              return pools;
            }).pipe(
              Effect.map((pools) =>
                pools
                  .filter((p) => p.name && p.mode === "User" && isAlchemyManaged(p.tags))
                  .map((p) => toAttrs(c.resourceGroup, c.name, p.name!, p)),
              ),
            ),
          { concurrency: 4 },
        );
        return perCluster.flat();
      }),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const cluster = output?.cluster ?? olds.cluster;
      const name = output?.name ?? (yield* poolName(id, olds.name));
      const observed = yield* getPool(resourceGroup, cluster, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, cluster, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* containerServiceClient;
      const { resourceGroup, cluster } = news;
      const name = news.name ?? output?.name ?? (yield* poolName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const scale = poolScale(news);
      const observed = yield* getPool(resourceGroup, cluster, name);
      const security =
        news.enableSecureBoot !== undefined || news.enableVtpm !== undefined
          ? {
              securityProfile: {
                ...observed?.securityProfile,
                ...(news.enableSecureBoot !== undefined ? { enableSecureBoot: news.enableSecureBoot } : {}),
                ...(news.enableVtpm !== undefined ? { enableVtpm: news.enableVtpm } : {}),
              },
            }
          : {};
      const network =
        news.allowedHostPorts !== undefined || news.applicationSecurityGroupIds !== undefined
          ? {
              networkProfile: {
                ...observed?.networkProfile,
                ...(news.allowedHostPorts !== undefined ? { allowedHostPorts: news.allowedHostPorts } : {}),
                ...(news.applicationSecurityGroupIds !== undefined
                  ? { applicationSecurityGroups: news.applicationSecurityGroupIds }
                  : {}),
              },
            }
          : {};
      const mutable: SdkAgentPool = {
        mode: news.mode ?? "User",
        ...scale,
        nodeLabels: news.nodeLabels ?? {},
        nodeTaints: news.nodeTaints ?? [],
        ...(news.orchestratorVersion !== undefined ? { orchestratorVersion: news.orchestratorVersion } : {}),
        ...(news.upgradeSettings !== undefined
          ? { upgradeSettings: { ...observed?.upgradeSettings, ...news.upgradeSettings } }
          : {}),
        ...(news.scaleDownMode !== undefined ? { scaleDownMode: news.scaleDownMode } : {}),
        ...security,
        ...network,
      };

      if (observed !== undefined && poolView(observed, news) === poolView(mutable, news) && !tagsDiffer(observed.tags, tags)) {
        return toAttrs(resourceGroup, cluster, name, observed);
      }
      const body: SdkAgentPool =
        observed === undefined
          ? {
              ...mutable,
              // An autoscaling pool starts at its minimum.
              ...(scale.enableAutoScaling ? { count: scale.minCount } : {}),
              tags,
              typePropertiesType: "VirtualMachineScaleSets",
              vmSize: news.vmSize ?? "Standard_D2s_v5",
              osType: news.osType ?? "Linux",
              osSKU: news.osSKU,
              availabilityZones: news.zones,
              vnetSubnetID: news.vnetSubnetId,
              maxPods: news.maxPods,
              scaleSetPriority: news.priority ?? "Regular",
              ...(news.priority === "Spot"
                ? { scaleSetEvictionPolicy: "Delete", spotMaxPrice: news.spotMaxPrice ?? -1 }
                : {}),
              osDiskSizeGB: news.osDiskSizeGB,
              osDiskType: news.osDiskType,
              kubeletDiskType: news.kubeletDiskType,
              podSubnetID: news.podSubnetId,
              enableNodePublicIP: news.enableNodePublicIP,
              nodePublicIPPrefixID: news.nodePublicIPPrefixId,
              enableEncryptionAtHost: news.enableEncryptionAtHost,
              enableFips: news.enableFips,
              enableUltraSSD: news.enableUltraSSD,
              gpuInstanceProfile: news.gpuInstanceProfile,
              ...(news.gpuDriver !== undefined ? { gpuProfile: { driver: news.gpuDriver } } : {}),
              workloadRuntime: news.workloadRuntime,
              kubeletConfig: news.kubeletConfig,
              linuxOSConfig: news.linuxOSConfig,
              proximityPlacementGroupID: news.proximityPlacementGroupId,
              capacityReservationGroupID: news.capacityReservationGroupId,
              hostGroupID: news.hostGroupId,
              messageOfTheDay:
                news.messageOfTheDay === undefined ? undefined : Buffer.from(news.messageOfTheDay).toString("base64"),
              ...(news.snapshotId !== undefined ? { creationData: { sourceResourceId: news.snapshotId } } : {}),
            }
          : // Keep the observed count while autoscaling: AKS owns it then.
            { ...observed, ...mutable, tags, ...(scale.enableAutoScaling ? { count: observed.count } : {}) };
      const pool = yield* azure("agentPools.createOrUpdate", () =>
        client.agentPools.createOrUpdate(resourceGroup, cluster, name, body),
      ).pipe(retryBusy);
      return toAttrs(resourceGroup, cluster, name, pool);
    }),

    delete: Effect.fn(function* ({ olds, output }) {
      const client = yield* containerServiceClient;
      const ignorePodDisruptionBudget = olds?.ignorePodDisruptionBudgetOnDelete ?? false;
      yield* ignoreNotFound(
        azure("agentPools.delete", () =>
          client.agentPools.delete(output.resourceGroup, output.cluster, output.name, { ignorePodDisruptionBudget }),
        ),
      ).pipe(retryBusy);
    }),
  });
