import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import picomatch from "picomatch";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { azureEnvironment } from "../Environment.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";

export interface ImageProps {
  /** Login server of the registry, e.g. `registry.loginServer`. Changing it replaces the image. */
  loginServer: string;
  /** Repository, e.g. `api` or `team/api`. Changing it replaces the image. */
  repository: string;
  /** Build context directory. */
  context: string;
  /** Dockerfile, relative to `context`. @default "Dockerfile" */
  dockerfile?: string;
  /** `--build-arg` values. */
  buildArgs?: Record<string, string>;
  /** Build stage to stop at (`--target`). */
  target?: string;
  /** Target platform. @default "linux/amd64" */
  platform?: string;
  /**
   * Image tag. A content hash of the build inputs by default, so every
   * change gets a new tag and nothing that pulls `:latest` moves under you.
   */
  tag?: string;
}

export interface ImageAttributes {
  /** Login server of the registry. */
  loginServer: string;
  /** Repository. */
  repository: string;
  /** Tag pushed. */
  tag: string;
  /** Manifest digest, `sha256:...`. */
  digest: string;
  /** Immutable reference, `<loginServer>/<repository>@sha256:...`: deploy this. */
  imageRef: string;
  /** Tagged reference, `<loginServer>/<repository>:<tag>`. */
  taggedRef: string;
  /** Hash of the build inputs (context files, Dockerfile, build args, target, platform). */
  contentHash: string;
}

export interface Image extends Resource<
  "Azure.ContainerRegistry.Image",
  ImageProps,
  ImageAttributes,
  never,
  Providers
> {}

/**
 * A container image built with the local Docker CLI and pushed to an Azure
 * Container Registry. It rebuilds when anything in the build context (minus
 * `.dockerignore`d files), the Dockerfile, build args, target or platform
 * changes. Pushing authenticates with the deploying Entra ID identity (it
 * needs `AcrPush`, which Owner and Contributor include); no admin user, and
 * your own `docker login` state is left alone.
 *
 * ### Building an Image
 * **Example:** Build `./api` and run it in a Container App
 * ```typescript
 * const registry = yield* Azure.ContainerRegistry.Registry("acr", { resourceGroup });
 * const image = yield* Azure.ContainerRegistry.Image("api", {
 *   loginServer: registry.loginServer,
 *   repository: "api",
 *   context: "./api",
 * });
 * // image.imageRef: "<registry>.azurecr.io/api@sha256:..."
 * ```
 *
 * @resource
 */
export const Image = Resource<Image>("Azure.ContainerRegistry.Image");

export class ImageError extends Data.TaggedError("Azure.ContainerRegistry.ImageError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

const imageError = (message: string) => (cause: unknown) =>
  new ImageError({ message: `${message}: ${(cause as Error)?.message ?? String(cause)}`, cause });

// ---------------------------------------------------------------------------
// Build inputs
// ---------------------------------------------------------------------------

const dockerignore = async (context: string) => {
  const text = await readFile(join(context, ".dockerignore"), "utf8").catch(() => "");
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"));
  // Later rules win; `!pattern` re-includes.
  const rules = lines.map((line) => {
    const negate = line.startsWith("!");
    const pattern = (negate ? line.slice(1) : line).replace(/^\/+/, "").replace(/\/+$/, "");
    const match = picomatch([pattern, `${pattern}/**`], { dot: true });
    return { negate, match };
  });
  return (path: string) => rules.reduce((ignored, rule) => (rule.match(path) ? !rule.negate : ignored), false);
};

const walk = async (root: string, dir: string, ignored: (path: string) => boolean, out: string[]) => {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    const rel = relative(root, full).split(sep).join("/");
    if (ignored(rel)) continue;
    if (entry.isDirectory()) await walk(root, full, ignored, out);
    else if (entry.isFile()) out.push(rel);
  }
  return out;
};

/** Hash of everything the build reads. */
export const contentHash = (props: ImageProps) =>
  Effect.tryPromise({
    try: async () => {
      const context = resolve(props.context);
      const dockerfile = props.dockerfile ?? "Dockerfile";
      const ignored = await dockerignore(context);
      const files = (await walk(context, context, (p) => p !== dockerfile && ignored(p), [])).sort();
      const hash = createHash("sha256");
      hash.update(JSON.stringify([dockerfile, props.buildArgs ?? {}, props.target ?? "", props.platform ?? "linux/amd64"]));
      for (const file of files) {
        hash.update(`\0${file}\0`);
        hash.update(await readFile(join(context, file)));
      }
      return hash.digest("hex");
    },
    catch: imageError(`Reading build context '${props.context}'`),
  });

// ---------------------------------------------------------------------------
// Docker CLI
// ---------------------------------------------------------------------------

const docker = (args: string[], env?: Record<string, string>) =>
  Effect.callback<string, ImageError>((resume) => {
    const child = spawn("docker", args, { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (cause) => resume(Effect.fail(imageError("Running docker (is it installed?)")(cause))));
    child.on("close", (code) =>
      resume(
        code === 0
          ? Effect.succeed(stdout + stderr)
          : Effect.fail(
              new ImageError({
                message: `docker ${args[0]} exited with ${code}: ${(stderr || stdout).trim().split("\n").slice(-15).join("\n")}`,
              }),
            ),
      ),
    );
    return Effect.sync(() => child.kill());
  });

// ---------------------------------------------------------------------------
// Registry auth (Entra ID token exchange)
// ---------------------------------------------------------------------------

/** An ACR refresh token for the deploying identity. */
const refreshToken = (loginServer: string) =>
  Effect.gen(function* () {
    const env = yield* azureEnvironment;
    const arm = (env.resourceManagerEndpoint ?? "https://management.azure.com").replace(/\/$/, "");
    return yield* Effect.tryPromise({
      try: async () => {
        const aad = await env.credential.getToken(`${arm}/.default`);
        if (!aad) throw new Error("no Entra ID token");
        const response = await fetch(`https://${loginServer}/oauth2/exchange`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ grant_type: "access_token", service: loginServer, access_token: aad.token }),
        });
        if (!response.ok) throw new Error(`${response.status} ${await response.text()}`);
        return ((await response.json()) as { refresh_token: string }).refresh_token;
      },
      catch: imageError(`Signing in to ${loginServer}`),
    });
  });

/** A registry access token for `scope` (e.g. `repository:api:pull,delete`). */
const accessToken = (loginServer: string, refresh: string, scope: string) =>
  Effect.tryPromise({
    try: async () => {
      const response = await fetch(`https://${loginServer}/oauth2/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", service: loginServer, scope, refresh_token: refresh }),
      });
      if (!response.ok) throw new Error(`${response.status} ${await response.text()}`);
      return ((await response.json()) as { access_token: string }).access_token;
    },
    catch: imageError(`Getting a ${loginServer} token`),
  });

const MANIFEST_TYPES = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

/** The digest `reference` (tag or digest) resolves to, or undefined if it isn't in the registry. */
const manifestDigest = (loginServer: string, repository: string, reference: string) =>
  Effect.gen(function* () {
    const refresh = yield* refreshToken(loginServer);
    const token = yield* accessToken(loginServer, refresh, `repository:${repository}:pull`);
    return yield* Effect.tryPromise({
      try: async () => {
        const response = await fetch(`https://${loginServer}/v2/${repository}/manifests/${reference}`, {
          method: "HEAD",
          headers: { authorization: `Bearer ${token}`, accept: MANIFEST_TYPES },
        });
        if (response.status === 404) return undefined;
        if (!response.ok) throw new Error(`${response.status}`);
        return response.headers.get("docker-content-digest") ?? undefined;
      },
      catch: imageError(`Reading ${repository}:${reference}`),
    });
  });

/** Push with a throwaway Docker config holding only this registry's token. */
const push = (loginServer: string, ref: string) =>
  Effect.acquireUseRelease(
    Effect.tryPromise({ try: () => mkdtemp(join(tmpdir(), "alchemy-acr-")), catch: imageError("Creating a temp dir") }),
    (dir) =>
      Effect.gen(function* () {
        const refresh = yield* refreshToken(loginServer);
        yield* Effect.tryPromise({
          try: () =>
            writeFile(join(dir, "config.json"), JSON.stringify({ auths: { [loginServer]: { identitytoken: refresh } } }), {
              mode: 0o600,
            }),
          catch: imageError("Writing the Docker config"),
        });
        return yield* docker(["push", ref], { DOCKER_CONFIG: dir });
      }),
    (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
  );

const toAttrs = (props: ImageProps, tag: string, digest: string, hash: string): ImageAttributes => ({
  loginServer: props.loginServer,
  repository: props.repository,
  tag,
  digest,
  imageRef: `${props.loginServer}/${props.repository}@${digest}`,
  taggedRef: `${props.loginServer}/${props.repository}:${tag}`,
  contentHash: hash,
});

export const ImageProvider = () =>
  Provider.succeed(Image, {
    stables: ["loginServer", "repository"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined) return undefined;
      const n = news as Partial<Record<keyof ImageProps, unknown>>;
      if (
        typeof n.loginServer === "string" &&
        typeof n.repository === "string" &&
        (n.loginServer.toLowerCase() !== output.loginServer.toLowerCase() || n.repository !== output.repository)
      ) {
        return { action: "replace", deleteFirst: false } as const;
      }
      // Files in the context aren't props: compare their hash (once every input is known).
      if (typeof n.context === "string" && isResolved(news)) {
        const hash = yield* contentHash(news as unknown as ImageProps);
        if (hash !== output.contentHash) return { action: "update" } as const;
      }
      return undefined;
    }),

    // Images aren't ARM resources; they go with their registry.
    list: listNone,

    read: Effect.fn(function* ({ output }) {
      if (output === undefined) return undefined;
      const digest = yield* manifestDigest(output.loginServer, output.repository, output.digest).pipe(
        Effect.catch(() => Effect.succeed(undefined)),
      );
      return digest === undefined ? undefined : output;
    }),

    reconcile: Effect.fn(function* ({ news, output }) {
      const hash = yield* contentHash(news);
      const tag = news.tag ?? hash.slice(0, 16);
      const ref = `${news.loginServer}/${news.repository}:${tag}`;

      // Observe: this exact build already pushed?
      if (output !== undefined && output.contentHash === hash && output.tag === tag) {
        const digest = yield* manifestDigest(news.loginServer, news.repository, tag);
        if (digest !== undefined) return toAttrs(news, tag, digest, hash);
      }

      // Ensure: build and push.
      yield* docker([
        "build",
        "--platform",
        news.platform ?? "linux/amd64",
        "-f",
        join(resolve(news.context), news.dockerfile ?? "Dockerfile"),
        "-t",
        ref,
        ...Object.entries(news.buildArgs ?? {}).flatMap(([k, v]) => ["--build-arg", `${k}=${v}`]),
        ...(news.target ? ["--target", news.target] : []),
        resolve(news.context),
      ]);
      const pushed = yield* push(news.loginServer, ref);
      const digest =
        pushed.match(/digest: (sha256:[0-9a-f]{64})/)?.[1] ??
        (yield* manifestDigest(news.loginServer, news.repository, tag));
      if (digest === undefined) {
        return yield* new ImageError({ message: `Pushed ${ref} but the registry doesn't report its digest` });
      }
      return toAttrs(news, tag, digest, hash);
    }),

    delete: Effect.fn(function* ({ output }) {
      // Delete the manifest (and with it the tag). A registry that's gone took it already.
      yield* Effect.gen(function* () {
        const refresh = yield* refreshToken(output.loginServer);
        const token = yield* accessToken(output.loginServer, refresh, `repository:${output.repository}:delete`);
        yield* Effect.tryPromise({
          try: async () => {
            const response = await fetch(
              `https://${output.loginServer}/v2/${output.repository}/manifests/${output.digest}`,
              { method: "DELETE", headers: { authorization: `Bearer ${token}` } },
            );
            if (!response.ok && response.status !== 404) throw new Error(`${response.status} ${await response.text()}`);
          },
          catch: imageError(`Deleting ${output.imageRef}`),
        });
      }).pipe(
        Effect.catchIf(
          (e) => /ENOTFOUND|getaddrinfo|Unable to connect|404|NAME_UNKNOWN/i.test(e.message),
          () => Effect.void,
        ),
      );
    }),
  });
