import type { TokenCredential } from "@azure/core-auth";
import { DefaultAzureCredential } from "@azure/identity";
import { BlobServiceClient, type ContainerClient, StorageSharedKeyCredential } from "@azure/storage-blob";
import { type BucketObjects, makeBucketState, type WriteCondition } from "alchemy/State/BucketState";
import { State, StateStoreError } from "alchemy/State/State";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Scope from "effect/Scope";

export interface BlobStateProps {
  /**
   * Storage account: its name, or its blob endpoint URL
   * (`https://<name>.blob.core.windows.net`, or a sovereign-cloud/Azurite URL).
   * @default process.env.AZURE_STORAGE_ACCOUNT
   */
  account?: string;
  /**
   * Blob container that holds the state.
   * @default "alchemy-state"
   */
  container?: string;
  /**
   * Blob name prefix, to share one container between several stores.
   * @default none: `<stack>/<stage>/...` at the container root
   */
  prefix?: string;
  /**
   * How to authenticate. An Entra ID credential needs the
   * `Storage Blob Data Contributor` role on the container or account.
   * @default `DefaultAzureCredential`, unless `accountKey` is given
   */
  credential?: TokenCredential;
  /**
   * Shared-key authentication instead of Entra ID. Prefer Entra ID; accounts
   * can disable shared keys.
   * @default process.env.AZURE_STORAGE_KEY when `credential` isn't given
   */
  accountKey?: string | Redacted.Redacted<string>;
  /**
   * Create the container on first use when it doesn't exist (needs the
   * Data Contributor role at account scope, or shared key).
   * @default true
   */
  createContainer?: boolean;
}

/**
 * Keep Alchemy's state in Azure Blob Storage, so a team or CI share it and a
 * lost laptop or failed CI run doesn't lose track of what was deployed.
 *
 * Built on Alchemy's bucket state store: one JSON blob per resource
 * (`<prefix>/<stack>/<stage>/<fqn>.json`), a lease blob per stage written
 * with ETag-conditional writes so two concurrent deploys of the same stage
 * can't interleave, and secrets sealed when a state encryption key is
 * configured.
 *
 * @example
 * ```ts
 * export default Alchemy.Stack(
 *   "app",
 *   {
 *     providers: Azure.providers(),
 *     state: Azure.blobState({ account: "mystateaccount" }),
 *   },
 *   program,
 * );
 * ```
 */
export const blobState = (props: BlobStateProps = {}) =>
  Layer.effect(
    State,
    Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const random = yield* SecureRandom.SecureRandom;
      return yield* Effect.cached(
        makeBucketState({
          id: "azure-blob",
          label: "Azure Blob",
          prefix: props.prefix,
          objects: Effect.suspend(() => blobObjects(props)),
        }).pipe(Scope.provide(scope), Effect.provideService(SecureRandom.SecureRandom, random)),
      );
    }),
  );

const storeError = (what: string, cause: unknown) => {
  const status = (cause as { statusCode?: number })?.statusCode;
  return new StateStoreError({
    message: `Azure Blob state store: ${what} failed${status ? ` (${status})` : ""}: ${
      (cause as Error)?.message ?? String(cause)
    }`,
    cause: cause instanceof Error ? cause : undefined,
    http: status === undefined ? undefined : { status },
  });
};

const call = <A>(what: string, f: () => Promise<A>) =>
  Effect.tryPromise({ try: f, catch: (cause) => storeError(what, cause) });

const statusOf = (cause: unknown) => (cause as { statusCode?: number })?.statusCode;

/** Run `f`; a failure with one of `statuses` becomes `undefined`. */
const unless = <A>(statuses: number[], f: () => Promise<A>) =>
  f().then(
    (value): A | undefined => value,
    (cause) => (statuses.includes(statusOf(cause) ?? 0) ? undefined : Promise.reject(cause)),
  );

const readAll = async (stream: NodeJS.ReadableStream | undefined) => {
  if (stream === undefined) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks).toString("utf8");
};

const containerClient = (props: BlobStateProps): ContainerClient => {
  const account = props.account ?? process.env.AZURE_STORAGE_ACCOUNT;
  if (!account) {
    throw new Error("Azure.blobState: set `account` or AZURE_STORAGE_ACCOUNT to the storage account name");
  }
  const url = account.includes("://") ? account : `https://${account}.blob.core.windows.net`;
  // The account name: the first host label, or the first path segment for an
  // emulator URL (`http://127.0.0.1:10000/devstoreaccount1`).
  const parsed = new URL(url);
  const name = account.includes("://")
    ? (parsed.pathname.split("/").find(Boolean) ?? parsed.hostname.split(".")[0]!)
    : account;
  const key = props.accountKey ?? (props.credential ? undefined : process.env.AZURE_STORAGE_KEY);
  const credential =
    props.credential ??
    (key !== undefined
      ? new StorageSharedKeyCredential(name, Redacted.isRedacted(key) ? Redacted.value(key) : key)
      : new DefaultAzureCredential());
  return new BlobServiceClient(url, credential).getContainerClient(props.container ?? "alchemy-state");
};

const conditionsFor = (condition: WriteCondition | undefined) =>
  condition === undefined
    ? undefined
    : "ifAbsent" in condition
      ? { ifNoneMatch: "*" }
      : { ifMatch: condition.ifVersion };

const blobObjects = (props: BlobStateProps): Effect.Effect<BucketObjects, StateStoreError> =>
  Effect.gen(function* () {
    const container = yield* Effect.try({
      try: () => containerClient(props),
      catch: (cause) => storeError("configuration", cause),
    });
    if (props.createContainer ?? true) {
      yield* call(`creating container '${container.containerName}'`, () => container.createIfNotExists());
    } else if (!(yield* call(`reading container '${container.containerName}'`, () => container.exists()))) {
      return yield* new StateStoreError({
        message: `Azure Blob state store: container '${container.containerName}' does not exist`,
      });
    }

    const objects: BucketObjects = {
      listKeys: (prefix) =>
        call(`listing '${prefix}'`, async () => {
          const keys: string[] = [];
          for await (const blob of container.listBlobsFlat({ prefix })) keys.push(blob.name);
          return keys;
        }),

      listChildren: (prefix) =>
        call(`listing '${prefix}'`, async () => {
          const children: string[] = [];
          for await (const item of container.listBlobsByHierarchy("/", { prefix })) {
            if (item.kind === "prefix") children.push(item.name.slice(prefix.length).replace(/\/$/, ""));
          }
          return children;
        }),

      read: (key) =>
        call(`reading '${key}'`, () =>
          unless([404], async () => {
            const response = await container.getBlobClient(key).download();
            return { text: await readAll(response.readableStreamBody), version: response.etag! };
          }),
        ),

      // A failed condition is 412, or 409 (BlobAlreadyExists) for `If-None-Match: *`.
      write: (key, body, condition) =>
        call(`writing '${key}'`, () =>
          unless([409, 412], async () => {
            const result = await container.getBlockBlobClient(key).upload(body, Buffer.byteLength(body), {
              blobHTTPHeaders: { blobContentType: "application/json" },
              conditions: conditionsFor(condition),
            });
            return result.etag!;
          }),
        ),

      delete: (key, ifVersion) =>
        call(`deleting '${key}'`, () =>
          unless([404, 412], () =>
            container
              .getBlobClient(key)
              .deleteIfExists({ conditions: ifVersion === undefined ? undefined : { ifMatch: ifVersion } }),
          ),
        ).pipe(Effect.asVoid),

      deleteMany: (keys) =>
        Effect.forEach(keys, (key) => objects.delete(key), { concurrency: 16, discard: true }),
    };
    return objects;
  });
