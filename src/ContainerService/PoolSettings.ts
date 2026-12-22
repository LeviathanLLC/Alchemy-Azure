import type { AgentPool as SdkAgentPool, ManagedClusterAgentPoolProfile } from "@azure/arm-containerservice";

/** How a node pool is upgraded. Unset fields keep AKS's values. */
export interface PoolUpgradeSettings {
  /** Extra nodes during an upgrade: a count (`"1"`) or a percentage (`"33%"`). AKS's default: `"10%"`. */
  maxSurge?: string;
  /** Nodes that may be unavailable during an upgrade, a count or a percentage. */
  maxUnavailable?: string;
  /** Minutes to wait for a node's pods to drain before failing. AKS's default: 30. */
  drainTimeoutInMinutes?: number;
  /** Minutes to wait after a node is upgraded before the next one. AKS's default: 0. */
  nodeSoakDurationInMinutes?: number;
  /** What to do with nodes that can't be drained. */
  undrainableNodeBehavior?: "Cordon" | "Schedule";
}

type Pool = SdkAgentPool | ManagedClusterAgentPoolProfile;

/** The upgrade settings `wanted` sets, as observed on `pool`. */
export const upgradeView = (pool: Pool, wanted: PoolUpgradeSettings | undefined) => {
  if (wanted === undefined) return null;
  const observed = (pool.upgradeSettings ?? {}) as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(wanted)
      .filter((k) => (wanted as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map((k) => [k, observed[k] ?? null]),
  );
};

/** Labels or taints are only compared when set, so ones AKS or others add aren't fought over. */
export const labelsView = (pool: Pool, wanted: Record<string, string> | undefined) =>
  wanted === undefined ? null : Object.entries(pool.nodeLabels ?? {}).sort();

export const taintsView = (pool: Pool, wanted: string[] | undefined) =>
  wanted === undefined ? null : [...(pool.nodeTaints ?? [])].sort();

/** Scale settings of a pool. */
export const poolScale = (pool: { count?: number; minCount?: number; maxCount?: number }) => {
  const autoscale = pool.minCount !== undefined && pool.maxCount !== undefined;
  return autoscale
    ? { enableAutoScaling: true, minCount: pool.minCount, maxCount: pool.maxCount }
    : { enableAutoScaling: false, count: pool.count ?? 1 };
};

export const observedScale = (pool: Pool) =>
  pool.enableAutoScaling
    ? { enableAutoScaling: true, minCount: pool.minCount, maxCount: pool.maxCount }
    : { enableAutoScaling: false, count: pool.count };
