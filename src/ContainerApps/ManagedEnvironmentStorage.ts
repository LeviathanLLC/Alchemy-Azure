import type { ManagedEnvironmentStorage as SdkStorage } from "@azure/arm-appcontainers";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import { azure, ignoreNotFound, orUndefinedIfNotFound, physicalName, sameName } from "../Arm.ts";
import { containerAppsClient } from "../Clients.ts";
import { listNone } from "../internal/List.ts";
import { reveal } from "../internal/Redaction.ts";
import type { Providers } from "../Providers.ts";
import { parseEnvironmentId } from "./internal/Environment.ts";

export interface ManagedEnvironmentStorageProps {
  /** ARM ID of the Container Apps environment. Changing it replaces the storage. */
  environmentId: string;
  /**
   * Storage name, which apps and jobs mount by: lowercase letters, digits
   * and `-`. Generated when omitted. Changing it replaces the storage.
   */
  name?: string;
  /** The Azure Files share (SMB) to mount. */
  azureFile: {
    /** Storage account name. */
    accountName: string;
    /**
     * Storage account key. Azure never returns it, so a key rotated outside
     * Alchemy isn't detected; a change here is.
     */
    accountKey: Redacted.Redacted<string> | string;
    /** File share name. */
    shareName: string;
    /** @default "ReadWrite" */
    accessMode?: "ReadOnly" | "ReadWrite";
  };
}

export interface ManagedEnvironmentStorageAttributes {
  /** Name of the storage: the `storageName` of a volume. */
  name: string;
  /** Name of the storage (alias of `name`). */
  storageName: string;
  /** ARM ID of the storage. */
  storageId: string;
  /** ARM ID of the environment. */
  environmentId: string;
}

export interface ManagedEnvironmentStorage extends Resource<
  "Azure.ContainerApps.ManagedEnvironmentStorage",
  ManagedEnvironmentStorageProps,
  ManagedEnvironmentStorageAttributes,
  never,
  Providers
> {}

/**
 * An Azure Files share registered with a Container Apps environment
 * (`Microsoft.App/managedEnvironments/storages`), for apps and jobs to mount
 * as a volume. Carries no tags, so an existing one with the same name is
 * adopted silently.
 *
 * ### Mounting a File Share
 * **Example:** Share from a storage account
 * ```typescript
 * const storage = yield* Azure.ContainerApps.ManagedEnvironmentStorage("media", {
 *   environmentId: env.environmentId,
 *   azureFile: {
 *     accountName: account.storageAccountName,
 *     accountKey: Redacted.make(accountKey),
 *     shareName: share.shareName,
 *   },
 * });
 * ```
 *
 * @resource
 */
export const ManagedEnvironmentStorage = Resource<ManagedEnvironmentStorage>(
  "Azure.ContainerApps.ManagedEnvironmentStorage",
);

const storageName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 32, lowercase: true });

const getStorage = (resourceGroup: string, environment: string, name: string) =>
  Effect.flatMap(containerAppsClient, (client) =>
    orUndefinedIfNotFound(
      azure("managedEnvironmentsStorages.get", () =>
        client.managedEnvironmentsStorages.get(resourceGroup, environment, name),
      ),
    ),
  );

const view = (s: SdkStorage | undefined) =>
  JSON.stringify({
    account: s?.properties?.azureFile?.accountName?.toLowerCase(),
    share: s?.properties?.azureFile?.shareName?.toLowerCase(),
    mode: s?.properties?.azureFile?.accessMode ?? "ReadWrite",
  });

const toAttrs = (environmentId: string, name: string, s: SdkStorage): ManagedEnvironmentStorageAttributes => ({
  name,
  storageName: name,
  storageId: s.id!,
  environmentId,
});

export const ManagedEnvironmentStorageProvider = () =>
  Provider.succeed(ManagedEnvironmentStorage, {
    stables: ["name", "storageName", "storageId", "environmentId"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, unknown>;
      for (const [key, current] of [
        ["name", output.name],
        ["environmentId", output.environmentId],
      ] as const) {
        if (n[key] === undefined || !isResolved(n[key])) continue;
        if (typeof n[key] !== "string" || !sameName(n[key] as string, current)) return { action: "replace" } as const;
      }
      return undefined;
    }),

    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const environmentId = output?.environmentId ?? olds.environmentId;
      const { resourceGroup, name: environment } = parseEnvironmentId(environmentId);
      const name = output?.name ?? (yield* storageName(id, olds.name));
      const observed = yield* getStorage(resourceGroup, environment, name);
      return observed === undefined ? undefined : toAttrs(environmentId, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, news, olds, output }) {
      const client = yield* containerAppsClient;
      const { environmentId } = news;
      const { resourceGroup, name: environment } = parseEnvironmentId(environmentId);
      const name = news.name ?? output?.name ?? (yield* storageName(id, undefined));
      const accountKey = reveal(news.azureFile.accountKey);
      const body: SdkStorage = {
        properties: {
          azureFile: {
            accountName: news.azureFile.accountName,
            accountKey,
            shareName: news.azureFile.shareName,
            accessMode: news.azureFile.accessMode ?? "ReadWrite",
          },
        },
      };

      const observed = yield* getStorage(resourceGroup, environment, name);
      // The key is write-only: compare it with the last deployed one.
      const keyChanged = olds?.azureFile?.accountKey === undefined || reveal(olds.azureFile.accountKey) !== accountKey;
      if (observed !== undefined && !keyChanged && view(observed) === view(body)) {
        return toAttrs(environmentId, name, observed);
      }
      const storage = yield* azure("managedEnvironmentsStorages.createOrUpdate", () =>
        client.managedEnvironmentsStorages.createOrUpdate(resourceGroup, environment, name, body),
      );
      return toAttrs(environmentId, name, storage);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* containerAppsClient;
      const { resourceGroup, name: environment } = parseEnvironmentId(output.environmentId);
      yield* ignoreNotFound(
        azure("managedEnvironmentsStorages.delete", () =>
          client.managedEnvironmentsStorages.delete(resourceGroup, environment, output.name),
        ),
      );
    }),
  });
