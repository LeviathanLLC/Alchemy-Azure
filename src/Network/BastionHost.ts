import type { BastionHost as SdkBastion } from "@azure/arm-network";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import {
  azure,
  desiredTags,
  ensureRegistered,
  hasCode,
  ignoreNotFound,
  isOwned,
  orUndefinedIfNotFound,
  physicalName,
  resolveLocation,
  retryWhile,
  tagsDiffer,
  userTags,
} from "../Arm.ts";
import { armDiff } from "../internal/Diff.ts";
import { listOwned } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { networkClient } from "./Client.ts";

export interface BastionHostProps {
  /** Resource group to create the host in. Changing it replaces it. */
  resourceGroup: string;
  /** Name of the host. Generated when omitted. Changing it replaces it. */
  name?: string;
  /**
   * Location of the host: the network's. Changing it replaces it.
   * @default the resource group's location
   */
  location?: string;
  /**
   * Tier. `Developer` is free and needs only `virtualNetworkId` (one session
   * at a time, portal only, limited regions). The others need `subnetId` (a
   * subnet named `AzureBastionSubnet`, /26 or larger) and `publicIpAddressId`
   * (a Standard static IP). Moving between `Developer` and the others
   * replaces the host; Basic to Standard to Premium upgrades in place.
   * @default "Developer"
   */
  sku?: "Developer" | "Basic" | "Standard" | "Premium";
  /** ARM ID of the network, for the `Developer` tier. */
  virtualNetworkId?: string;
  /** ARM ID of the `AzureBastionSubnet` subnet (not `Developer`). */
  subnetId?: string;
  /** ARM ID of the public IP (not `Developer`). */
  publicIpAddressId?: string;
  /** Native client (`az network bastion ssh/tunnel`) support. Standard and up. @default false */
  enableTunneling?: boolean;
  /** Connect to VMs by private IP, including peered networks. Standard and up. @default false */
  enableIpConnect?: boolean;
  /** Shareable links. Standard and up. @default false */
  enableShareableLink?: boolean;
  /** File upload and download. Standard and up. @default false */
  enableFileCopy?: boolean;
  /** Turn off copy and paste in sessions. Standard and up. @default false */
  disableCopyPaste?: boolean;
  /** Scale units (2-50), each about 20 concurrent RDP sessions. Standard and up. @default 2 */
  scaleUnits?: number;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface BastionHostAttributes {
  /** Name of the host. */
  name: string;
  /** ARM ID of the host. */
  bastionHostId: string;
  /** DNS name of the host. */
  dnsName: string;
  /** Resource group of the host. */
  resourceGroup: string;
  /** Location of the host. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface BastionHost extends Resource<
  "Azure.Network.BastionHost",
  BastionHostProps,
  BastionHostAttributes,
  never,
  Providers
> {}

/**
 * Azure Bastion (`Microsoft.Network/bastionHosts`): SSH and RDP to VMs
 * through the portal or the Azure CLI, without public IPs on the VMs.
 *
 * ### Free Developer Bastion
 * **Example:** Browser SSH to private VMs in one network
 * ```typescript
 * yield* Azure.Network.BastionHost("ssh", { resourceGroup, virtualNetworkId: vnet.virtualNetworkId });
 * ```
 *
 * ### Standard Bastion with Native Client Support
 * **Example:** `az network bastion ssh` to VMs
 * ```typescript
 * const subnet = yield* Azure.Network.Subnet("bastion", {
 *   resourceGroup, virtualNetwork: vnet.virtualNetworkName, name: "AzureBastionSubnet", addressPrefix: "10.0.255.0/26",
 * });
 * const ip = yield* Azure.Network.PublicIPAddress("bastion", { resourceGroup });
 * yield* Azure.Network.BastionHost("ssh", {
 *   resourceGroup, sku: "Standard", subnetId: subnet.subnetId, publicIpAddressId: ip.publicIpAddressId, enableTunneling: true,
 * });
 * ```
 *
 * @resource
 */
export const BastionHost = Resource<BastionHost>("Azure.Network.BastionHost");

const bastionName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 80 });

const getBastion = (resourceGroup: string, name: string) =>
  Effect.flatMap(networkClient, (client) =>
    orUndefinedIfNotFound(azure("bastionHosts.get", () => client.bastionHosts.get(resourceGroup, name))),
  );

const toAttrs = (resourceGroup: string, name: string, b: SdkBastion): BastionHostAttributes => ({
  name,
  bastionHostId: b.id!,
  dnsName: b.dnsName ?? "",
  resourceGroup,
  location: b.location ?? "",
  tags: userTags(b.tags),
});

const isDeveloper = (sku: string | undefined) => (sku ?? "Developer") === "Developer";

export const BastionHostProvider = () =>
  Provider.succeed(BastionHost, {
    stables: ["name", "bastionHostId", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      const placed = armDiff(news, output, olds, ["virtualNetworkId", "subnetId", "publicIpAddressId"]);
      if (placed !== undefined) return placed;
      const sku = (news as { sku?: unknown }).sku;
      if (olds !== undefined && (typeof sku === "string" || sku === undefined) && isDeveloper(sku) !== isDeveloper(olds.sku))
        return { action: "replace", deleteFirst: typeof (news as { name?: unknown }).name === "string" } as const;
      return undefined;
    }),

    list: () =>
      listOwned("Microsoft.Network/bastionHosts", (r) =>
        getBastion(r.resourceGroup, r.name).pipe(Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o))),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* bastionName(id, olds.name));
      const observed = yield* getBastion(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Network");
      const client = yield* networkClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* bastionName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);
      const sku = news.sku ?? "Developer";
      const developer = sku === "Developer";
      const features = developer
        ? {}
        : {
            enableTunneling: news.enableTunneling ?? false,
            enableIpConnect: news.enableIpConnect ?? false,
            enableShareableLink: news.enableShareableLink ?? false,
            enableFileCopy: news.enableFileCopy ?? false,
            disableCopyPaste: news.disableCopyPaste ?? false,
            ...(sku === "Basic" ? {} : { scaleUnits: news.scaleUnits ?? 2 }),
          };

      let observed = yield* getBastion(resourceGroup, name);
      const inSync =
        observed !== undefined &&
        observed.sku?.name === sku &&
        Object.entries(features).every(([k, v]) => ((observed as Record<string, unknown>)[k] ?? (k === "scaleUnits" ? 2 : false)) === v) &&
        !tagsDiffer(observed.tags, tags);
      if (!inSync) {
        const location = yield* resolveLocation(resourceGroup, news.location, observed?.location ?? output?.location);
        observed = yield* azure("bastionHosts.createOrUpdate", () =>
          client.bastionHosts.createOrUpdate(resourceGroup, name, {
            location,
            tags,
            sku: { name: sku },
            ...(developer
              ? { virtualNetwork: { id: news.virtualNetworkId! } }
              : {
                  ipConfigurations: [
                    {
                      name: "ipconfig1",
                      subnet: { id: news.subnetId! },
                      publicIPAddress: { id: news.publicIpAddressId! },
                      privateIPAllocationMethod: "Dynamic",
                    },
                  ],
                }),
            ...features,
          }),
        ).pipe(
          // Azure reports the network as not found while it's still Updating (subnets, peerings).
          retryWhile(hasCode("BastionHostVirtualNetworkNotFound", "AnotherOperationInProgress"), { times: 18, spacing: "10 seconds" }),
        );
      }
      return toAttrs(resourceGroup, name, observed!);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* networkClient;
      yield* ignoreNotFound(
        azure("bastionHosts.delete", () => client.bastionHosts.delete(output.resourceGroup, output.name)),
      );
    }),
  });
