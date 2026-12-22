import type { Snapshot as SdkSnapshot } from "@azure/arm-containerservice";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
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
import { listOwned } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { containerServiceClient } from "./Client.ts";

export interface SnapshotProps {
  /** Resource group of the snapshot. Changing it replaces the snapshot. */
  resourceGroup: string;
  /** Name of the snapshot. Generated when omitted. Changing it replaces the snapshot. */
  name?: string;
  /** Location of the snapshot. Changing it replaces the snapshot. @default the resource group's location */
  location?: string;
  /** ARM ID of the node pool to snapshot (`agentPool.agentPoolId`). Changing it takes a new snapshot. */
  sourceAgentPoolId: string;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface SnapshotAttributes {
  /** Name of the snapshot. */
  name: string;
  /** ARM ID of the snapshot: pass it as an `AgentPool`'s `snapshotId`. */
  snapshotId: string;
  /** Resource group of the snapshot. */
  resourceGroup: string;
  /** Location of the snapshot. */
  location: string;
  /** Kubernetes version of the snapshotted nodes. */
  kubernetesVersion: string | undefined;
  /** Node image version of the snapshotted nodes. */
  nodeImageVersion: string | undefined;
  /** OS SKU of the snapshotted nodes. */
  osSku: string | undefined;
  /** VM size of the snapshotted nodes. */
  vmSize: string | undefined;
  /** User tags. */
  tags: Record<string, string>;
}

export interface Snapshot extends Resource<
  "Azure.ContainerService.Snapshot",
  SnapshotProps,
  SnapshotAttributes,
  never,
  Providers
> {}

/**
 * A node pool snapshot (`Microsoft.ContainerService/snapshots`): the node
 * image and Kubernetes version of a pool, frozen, so new pools (in this
 * cluster or another) start from exactly the same image.
 *
 * ### Pinning a Node Image
 * **Example:** Create a pool from another pool's snapshot
 * ```typescript
 * const snapshot = yield* Azure.ContainerService.Snapshot("golden", {
 *   resourceGroup: group.resourceGroupName,
 *   sourceAgentPoolId: pool.agentPoolId,
 * });
 * yield* Azure.ContainerService.AgentPool("pinned", {
 *   resourceGroup: cluster.resourceGroup,
 *   cluster: cluster.clusterName,
 *   snapshotId: snapshot.snapshotId,
 * });
 * ```
 *
 * @resource
 */
export const Snapshot = Resource<Snapshot>("Azure.ContainerService.Snapshot");

const snapshotName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 63 });

const getSnapshot = (resourceGroup: string, name: string) =>
  Effect.flatMap(containerServiceClient, (client) =>
    orUndefinedIfNotFound(azure("snapshots.get", () => client.snapshots.get(resourceGroup, name))),
  );

const toAttrs = (resourceGroup: string, name: string, s: SdkSnapshot): SnapshotAttributes => ({
  name,
  snapshotId: s.id!,
  resourceGroup,
  location: s.location,
  kubernetesVersion: s.kubernetesVersion,
  nodeImageVersion: s.nodeImageVersion,
  osSku: s.osSku,
  vmSize: s.vmSize,
  tags: userTags(s.tags),
});

export const SnapshotProvider = () =>
  Provider.succeed(Snapshot, {
    stables: [
      "name",
      "snapshotId",
      "resourceGroup",
      "location",
      "kubernetesVersion",
      "nodeImageVersion",
      "osSku",
      "vmSize",
    ],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, ["sourceAgentPoolId"]);
    }),

    list: () =>
      listOwned("Microsoft.ContainerService/snapshots", (r) =>
        getSnapshot(r.resourceGroup, r.name).pipe(
          Effect.map((s) => (s === undefined ? undefined : toAttrs(r.resourceGroup, r.name, s))),
        ),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* snapshotName(id, olds.name));
      const observed = yield* getSnapshot(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.ContainerService");
      const client = yield* containerServiceClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* snapshotName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);

      const observed = yield* getSnapshot(resourceGroup, name);
      if (observed !== undefined) {
        if (!tagsDiffer(observed.tags, tags)) return toAttrs(resourceGroup, name, observed);
        const updated = yield* azure("snapshots.updateTags", () =>
          client.snapshots.updateTags(resourceGroup, name, { tags }),
        );
        return toAttrs(resourceGroup, name, updated);
      }
      const location = yield* resolveLocation(resourceGroup, news.location, output?.location);
      const snapshot = yield* azure("snapshots.createOrUpdate", () =>
        client.snapshots.createOrUpdate(resourceGroup, name, {
          location,
          tags,
          snapshotType: "NodePool",
          creationData: { sourceResourceId: news.sourceAgentPoolId },
        }),
      );
      return toAttrs(resourceGroup, name, snapshot);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* containerServiceClient;
      yield* ignoreNotFound(azure("snapshots.delete", () => client.snapshots.delete(output.resourceGroup, output.name)));
    }),
  });
