import type {
  ContainerGroup as SdkContainerGroup,
  ContainerGroupIdentity,
  ImageRegistryCredential,
} from "@azure/arm-containerinstance";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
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
import { secretDigest } from "../internal/SecretDigest.ts";
import type { Providers } from "../Providers.ts";
import { containerInstanceClient } from "./Client.ts";

export interface ContainerGroupContainer {
  /** Container name, unique in the group. */
  name: string;
  /** Image, e.g. `mcr.microsoft.com/azuredocs/aci-helloworld` or an `Azure.ContainerRegistry.Image`'s `imageRef`. */
  image: string;
  /** vCPUs. @default 1 */
  cpu?: number;
  /** Memory in GB. @default 1.5 */
  memoryInGB?: number;
  /** Overrides the image's entrypoint. */
  command?: string[];
  /** TCP ports the container listens on. */
  ports?: number[];
  /** Environment variables. `Redacted` values are secure values Azure never returns. */
  env?: Record<string, string | Redacted.Redacted<string>>;
}

export interface ContainerGroupProps {
  /** Resource group to create the group in. Changing it replaces the group. */
  resourceGroup: string;
  /** Name of the group: 1-63 lowercase letters, digits and hyphens. Generated when omitted. Changing it replaces the group. */
  name?: string;
  /**
   * Location of the group. Changing it replaces the group.
   * @default the resource group's location
   */
  location?: string;
  /** The containers, which share a network namespace and lifecycle. */
  containers: ContainerGroupContainer[];
  /** Changing it replaces the group. @default "Linux" */
  osType?: "Linux" | "Windows";
  /** @default "Always" */
  restartPolicy?: "Always" | "OnFailure" | "Never";
  /**
   * Expose the containers' ports on a public IP, optionally with a DNS name
   * (`<label>.<region>.azurecontainer.io`). Changing it replaces the group.
   */
  publicIp?: boolean | { dnsNameLabel?: string };
  /** ARM ID of a subnet (delegated to `Microsoft.ContainerInstance/containerGroups`) for a private group. Changing it replaces the group. */
  subnetId?: string;
  /** Managed identities of the group. */
  identity?: {
    systemAssigned?: boolean;
    /** ARM IDs of user-assigned identities. */
    userAssigned?: string[];
  };
  /**
   * Credentials for a private registry: a user-assigned identity with
   * `AcrPull` (preferred), or a user name and password.
   */
  registry?:
    | { server: string; identity: string }
    | { server: string; username: string; password: Redacted.Redacted<string> };
  /** User tags. */
  tags?: Record<string, string>;
}

export interface ContainerGroupAttributes {
  /** Name of the group. */
  name: string;
  /** ARM ID of the group. */
  containerGroupId: string;
  /** Resource group of the group. */
  resourceGroup: string;
  /** Location of the group. */
  location: string;
  /** IP address (public or private), once assigned. */
  ipAddress: string | undefined;
  /** Public DNS name, when `publicIp.dnsNameLabel` is set. */
  fqdn: string | undefined;
  /** Object ID of the system-assigned identity, when enabled. */
  principalId: string | undefined;
  /** User tags. */
  tags: Record<string, string>;
}

export interface ContainerGroup extends Resource<
  "Azure.ContainerInstance.ContainerGroup",
  ContainerGroupProps,
  ContainerGroupAttributes,
  never,
  Providers
> {}

/**
 * An Azure Container Instances group (`Microsoft.ContainerInstance/containerGroups`):
 * containers run directly, billed per second of vCPU and memory, with no
 * cluster or environment around them.
 *
 * ### Running a Container
 * **Example:** A public web container
 * ```typescript
 * const web = yield* Azure.ContainerInstance.ContainerGroup("web", {
 *   resourceGroup,
 *   containers: [{ name: "web", image: "mcr.microsoft.com/azuredocs/aci-helloworld", ports: [80] }],
 *   publicIp: { dnsNameLabel: "my-hello" },
 * });
 * // web.fqdn: "my-hello.<region>.azurecontainer.io"
 * ```
 *
 * @resource
 */
export const ContainerGroup = Resource<ContainerGroup>("Azure.ContainerInstance.ContainerGroup");

const groupName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 63, lowercase: true });

const getGroup = (resourceGroup: string, name: string) =>
  Effect.flatMap(containerInstanceClient, (client) =>
    orUndefinedIfNotFound(azure("containerGroups.get", () => client.containerGroups.get(resourceGroup, name))),
  );

const SECRETS_TAG = "alchemy::secrets";

const reveal = (v: string | Redacted.Redacted<string>) => (Redacted.isRedacted(v) ? Redacted.value(v) : v);

/** Secure values and registry passwords are write-only: track a digest of them in a tag. */
const secretsDigest = (instanceId: string, news: ContainerGroupProps) =>
  secretDigest(
    instanceId,
    JSON.stringify([
      news.containers.map((c) =>
        Object.entries(c.env ?? {})
          .filter(([, v]) => Redacted.isRedacted(v))
          .map(([k, v]) => [k, reveal(v)])
          .sort(),
      ),
      news.registry && "password" in news.registry ? Redacted.value(news.registry.password) : "",
    ]),
  );

const identityFor = (identity: ContainerGroupProps["identity"]): ContainerGroupIdentity | undefined => {
  const system = identity?.systemAssigned === true;
  const users = identity?.userAssigned ?? [];
  if (!system && users.length === 0) return undefined;
  return {
    type: system && users.length > 0 ? "SystemAssigned, UserAssigned" : system ? "SystemAssigned" : "UserAssigned",
    userAssignedIdentities: users.length > 0 ? Object.fromEntries(users.map((id) => [id, {}])) : undefined,
  };
};

/** What we manage of a group, normalized for comparison. */
const view = (g: SdkContainerGroup) => ({
  containers: g.containers.map((c) => ({
    name: c.name,
    image: c.image ?? "",
    cpu: c.resources?.requests.cpu ?? 0,
    memoryInGB: c.resources?.requests.memoryInGB ?? 0,
    command: c.command ?? [],
    ports: (c.ports ?? []).map((p) => p.port).sort((a, b) => a - b),
    // Secure values come back without a value: compare their names; the tag covers the values.
    env: (c.environmentVariables ?? [])
      .map((e) => [e.name, e.value ?? null] as const)
      .sort(([a], [b]) => a.localeCompare(b)),
  })),
  restartPolicy: g.restartPolicy ?? "Always",
  identity: (g.identity?.type ?? "None").replace(/\s/g, "").toLowerCase(),
  userIdentities: Object.keys(g.identity?.userAssignedIdentities ?? {}).map((k) => k.toLowerCase()).sort(),
  registry: (g.imageRegistryCredentials ?? []).map((r) => [r.server, r.identity?.toLowerCase() ?? r.username ?? ""]),
});

const desiredBody = (news: ContainerGroupProps, location: string, tags: Record<string, string>): SdkContainerGroup => {
  const ports = [...new Set(news.containers.flatMap((c) => c.ports ?? []))].sort((a, b) => a - b);
  const publicIp = news.publicIp === undefined || news.publicIp === false ? undefined : news.publicIp;
  const registry: ImageRegistryCredential[] | undefined = news.registry
    ? [
        "identity" in news.registry
          ? { server: news.registry.server, identity: news.registry.identity }
          : {
              server: news.registry.server,
              username: news.registry.username,
              password: Redacted.value(news.registry.password),
            },
      ]
    : undefined;
  return {
    location,
    tags,
    identity: identityFor(news.identity),
    osType: news.osType ?? "Linux",
    restartPolicy: news.restartPolicy ?? "Always",
    imageRegistryCredentials: registry,
    subnetIds: news.subnetId ? [{ id: news.subnetId }] : undefined,
    ipAddress:
      publicIp !== undefined
        ? {
            type: "Public",
            ports: ports.map((port) => ({ port, protocol: "TCP" })),
            dnsNameLabel: publicIp === true ? undefined : publicIp.dnsNameLabel,
          }
        : news.subnetId !== undefined && ports.length > 0
          ? { type: "Private", ports: ports.map((port) => ({ port, protocol: "TCP" })) }
          : undefined,
    containers: news.containers.map((c) => ({
      name: c.name,
      image: c.image,
      command: c.command,
      ports: c.ports?.map((port) => ({ port, protocol: "TCP" })),
      resources: { requests: { cpu: c.cpu ?? 1, memoryInGB: c.memoryInGB ?? 1.5 } },
      environmentVariables: Object.entries(c.env ?? {}).map(([name, v]) =>
        Redacted.isRedacted(v) ? { name, secureValue: Redacted.value(v) } : { name, value: v },
      ),
    })),
  };
};

const toAttrs = (resourceGroup: string, name: string, g: SdkContainerGroup): ContainerGroupAttributes => ({
  name,
  containerGroupId: g.id!,
  resourceGroup,
  location: g.location ?? "",
  ipAddress: g.ipAddress?.ip,
  fqdn: g.ipAddress?.fqdn,
  principalId: g.identity?.principalId,
  tags: userTags(g.tags),
});

/**
 * A just-granted `AcrPull` takes a minute or two to reach the registry;
 * ACI reports that as an inaccessible image.
 */
const retryPull = retryWhile(hasCode("InaccessibleImage", "RegistryErrorResponse"), {
  times: 18,
  spacing: "10 seconds",
});

export const ContainerGroupProvider = () =>
  Provider.succeed(ContainerGroup, {
    stables: ["name", "containerGroupId", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, ["osType", "publicIp", "subnetId"]);
    }),

    list: () =>
      listOwned("Microsoft.ContainerInstance/containerGroups", (r) =>
        getGroup(r.resourceGroup, r.name).pipe(Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o))),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* groupName(id, olds.name));
      const observed = yield* getGroup(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, instanceId, news, output }) {
      yield* ensureRegistered("Microsoft.ContainerInstance");
      const client = yield* containerInstanceClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* groupName(id, undefined));
      const tags = { ...(yield* desiredTags(id, news.tags)), [SECRETS_TAG]: secretsDigest(instanceId, news) };

      // Observe.
      let observed = yield* getGroup(resourceGroup, name);
      const location = yield* resolveLocation(resourceGroup, news.location, observed?.location ?? output?.location);
      const desired = desiredBody(news, location, tags);
      const inSync =
        observed !== undefined &&
        JSON.stringify(view(observed)) === JSON.stringify(view(desired)) &&
        !tagsDiffer(observed.tags, tags);

      // Ensure + sync: PUT is an upsert (a changed container restarts the group).
      if (!inSync) {
        observed = yield* azure("containerGroups.createOrUpdate", () =>
          client.containerGroups.createOrUpdate(resourceGroup, name, desired),
        ).pipe(retryPull);
      }
      return toAttrs(resourceGroup, name, observed!);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* containerInstanceClient;
      yield* ignoreNotFound(
        azure("containerGroups.delete", () => client.containerGroups.delete(output.resourceGroup, output.name)),
      );
    }),
  });
