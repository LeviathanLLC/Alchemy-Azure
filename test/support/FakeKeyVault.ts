import type { PipelinePolicy } from "@azure/core-rest-pipeline";

/**
 * An in-memory Key Vault data plane (secrets, keys, certificates) served by
 * the fake ARM server under `/kvdp/<vault>/...`, plus the pipeline policy that
 * routes `https://<vault>.vault.azure.net/...` there. The policy must run
 * after the SDK's challenge-auth policy (position `perRetry`), so the SDK
 * still verifies the challenge against the real vault host.
 */
export const keyVaultRedirect = (fakeUrl: string): PipelinePolicy => ({
  name: "fakeKeyVaultRedirect",
  sendRequest: async (request, next) => {
    const url = new URL(request.url);
    const vault = url.hostname.match(/^([^.]+)\.vault\.azure\.net$/)?.[1];
    if (vault === undefined) return next(request);
    const original = request.url;
    request.url = `${fakeUrl}/kvdp/${vault}${url.pathname}${url.search}`;
    try {
      return await next(request);
    } finally {
      request.url = original;
    }
  },
});

interface Version {
  version: string;
  created: number;
  body: any;
}

interface Item {
  versions: Version[];
  extra: any;
}

const now = () => Math.floor(Date.now() / 1000);
const newVersion = () => crypto.randomUUID().replace(/-/g, "");
const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const notFound = (code: string) => Response.json({ error: { code, message: `${code}` } }, { status: 404 });

export const startFakeKeyVault = () => {
  const stores = new Map<string, Map<string, Item>>();
  const deleted = new Map<string, Map<string, Item>>();
  const store = (vault: string, kind: string) => {
    const key = `${vault}/${kind}`;
    if (!stores.has(key)) stores.set(key, new Map());
    if (!deleted.has(key)) deleted.set(key, new Map());
    return { live: stores.get(key)!, gone: deleted.get(key)! };
  };

  const id = (vault: string, kind: string, name: string, version?: string) =>
    `https://${vault}.vault.azure.net/${kind}/${name}${version ? `/${version}` : ""}`;

  const latest = (item: Item) => item.versions.at(-1)!;

  const secretBundle = (vault: string, name: string, v: Version) => ({
    ...v.body,
    id: id(vault, "secrets", name, v.version),
  });

  const keyBundle = (vault: string, name: string, v: Version) => ({
    ...v.body,
    key: { ...v.body.key, kid: id(vault, "keys", name, v.version) },
  });

  const certBundle = (vault: string, name: string, item: Item, v: Version) => ({
    ...v.body,
    id: id(vault, "certificates", name, v.version),
    kid: id(vault, "keys", name, v.version),
    sid: id(vault, "secrets", name, v.version),
    policy: item.extra.policy,
  });

  const attributes = (body: any, previous?: any) => ({
    enabled: true,
    ...previous,
    ...body?.attributes,
    created: previous?.created ?? now(),
    updated: now(),
    recoveryLevel: "Recoverable+Purgeable",
  });

  const bundle = (vault: string, kind: string, name: string, item: Item) => {
    const v = latest(item);
    if (kind === "secrets") return secretBundle(vault, name, v);
    if (kind === "keys") return keyBundle(vault, name, v);
    return certBundle(vault, name, item, v);
  };

  /** Handle `/kvdp/<vault>/...`, or return undefined. */
  const handle = (request: { method: string; path: string; body: any; headers: Headers }): Response | undefined => {
    const match = request.path.match(/^\/kvdp\/([^/]+)\/(.*)$/);
    if (!match) return undefined;
    if (!request.headers.get("authorization")) {
      return new Response(null, {
        status: 401,
        headers: {
          "WWW-Authenticate":
            'Bearer authorization="https://login.microsoftonline.com/00000000-0000-4000-8000-000000000002", resource="https://vault.azure.net"',
        },
      });
    }
    const vault = match[1]!;
    const [collection, name, rest, extra] = match[2]!.split("/");
    const { method, body } = request;

    // Deleted objects: get, purge, recover.
    const deletedKind = collection?.match(/^deleted(secrets|keys|certificates)$/)?.[1];
    if (deletedKind && name) {
      const { live, gone } = store(vault, deletedKind);
      const item = gone.get(name);
      if (!item) return notFound("NotFound");
      if (method === "GET") return Response.json({ recoveryId: `https://${vault}.vault.azure.net/${collection}/${name}`, ...bundle(vault, deletedKind, name, item) });
      if (method === "DELETE") {
        gone.delete(name);
        return new Response(null, { status: 204 });
      }
      if (method === "POST" && rest === "recover") {
        gone.delete(name);
        live.set(name, item);
        return Response.json(bundle(vault, deletedKind, name, item));
      }
    }

    const kind = collection as "secrets" | "keys" | "certificates";
    if (!["secrets", "keys", "certificates"].includes(kind) || !name) return notFound("NotFound");
    const { live, gone } = store(vault, kind);
    const item = live.get(name);

    if (method === "DELETE" && rest === undefined) {
      if (!item) return notFound(`${kind}NotFound`);
      live.delete(name);
      gone.set(name, item);
      return Response.json({ recoveryId: `https://${vault}.vault.azure.net/deleted${kind}/${name}`, ...bundle(vault, kind, name, item) });
    }

    if (kind === "secrets") {
      if (method === "PUT" && rest === undefined) {
        if (gone.has(name)) return Response.json({ error: { code: "Conflict", message: "Secret is currently in a deleted but recoverable state" } }, { status: 409 });
        const next = item ?? { versions: [], extra: {} };
        const v = { version: newVersion(), created: now(), body: { value: body.value, contentType: body.contentType, tags: body.tags, attributes: attributes(body) } };
        next.versions.push(v);
        live.set(name, next);
        return Response.json(secretBundle(vault, name, v));
      }
      if (!item) return notFound("SecretNotFound");
      if (method === "GET" && rest === "versions") {
        return Response.json({ value: item.versions.map((v) => ({ id: id(vault, kind, name, v.version), attributes: v.body.attributes, tags: v.body.tags, contentType: v.body.contentType })), nextLink: null });
      }
      const v = rest ? item.versions.find((x) => x.version === rest) : latest(item);
      if (!v) return notFound("SecretNotFound");
      if (method === "GET") {
        if (v.body.attributes.enabled === false) {
          return Response.json({ error: { code: "Forbidden", message: "Operation get is not allowed on a disabled secret." } }, { status: 403 });
        }
        return Response.json(secretBundle(vault, name, v));
      }
      if (method === "PATCH") {
        v.body = { ...v.body, ...(body.contentType !== undefined ? { contentType: body.contentType } : {}), ...(body.tags !== undefined ? { tags: body.tags } : {}), attributes: attributes(body, v.body.attributes) };
        const { value: _value, ...withoutValue } = secretBundle(vault, name, v);
        return Response.json(withoutValue);
      }
    }

    if (kind === "keys") {
      if (method === "POST" && rest === "create") {
        if (gone.has(name)) return Response.json({ error: { code: "Conflict", message: "deleted but recoverable" } }, { status: 409 });
        const next = item ?? { versions: [], extra: {} };
        const ec = String(body.kty).startsWith("EC");
        const ops = body.key_ops ?? (ec ? ["sign", "verify"] : ["encrypt", "decrypt", "sign", "verify", "wrapKey", "unwrapKey"]);
        const v = {
          version: newVersion(),
          created: now(),
          body: {
            key: ec
              ? { kty: body.kty, crv: body.crv ?? "P-256", x: b64url(new Uint8Array(32)), y: b64url(new Uint8Array(32)), key_ops: ops }
              : { kty: body.kty, n: b64url(new Uint8Array((body.key_size ?? 2048) / 8)), e: "AQAB", key_ops: ops },
            tags: body.tags,
            attributes: attributes(body),
          },
        };
        next.versions.push(v);
        live.set(name, next);
        return Response.json(keyBundle(vault, name, v));
      }
      if (!item) return notFound("KeyNotFound");
      if (rest === "rotationpolicy") {
        if (method === "PUT") item.extra.rotationPolicy = { ...body, id: `${id(vault, kind, name)}/rotationpolicy` };
        return Response.json(item.extra.rotationPolicy ?? { id: `${id(vault, kind, name)}/rotationpolicy`, lifetimeActions: [{ trigger: { timeBeforeExpiry: "P30D" }, action: { type: "Notify" } }], attributes: {} });
      }
      const v = rest ? item.versions.find((x) => x.version === rest) : latest(item);
      if (!v) return notFound("KeyNotFound");
      if (method === "GET") return Response.json(keyBundle(vault, name, v));
      if (method === "PATCH") {
        v.body = { ...v.body, ...(body.tags !== undefined ? { tags: body.tags } : {}), key: { ...v.body.key, ...(body.key_ops ? { key_ops: body.key_ops } : {}) }, attributes: attributes(body, v.body.attributes) };
        return Response.json(keyBundle(vault, name, v));
      }
    }

    if (kind === "certificates") {
      if (method === "POST" && rest === "create") {
        if (gone.has(name)) return Response.json({ error: { code: "Conflict", message: "deleted but recoverable" } }, { status: 409 });
        const next = item ?? { versions: [], extra: {} };
        next.extra.policy = { ...body.policy, id: `${id(vault, kind, name)}/policy` };
        const thumb = new Uint8Array(20);
        crypto.getRandomValues(thumb);
        const v = { version: newVersion(), created: now(), body: { x5t: b64url(thumb), cer: b64url(new Uint8Array(8)), tags: body.tags, attributes: attributes(body) } };
        next.versions.push(v);
        live.set(name, next);
        return Response.json({ id: `${id(vault, kind, name)}/pending`, status: "inProgress", csr: "" }, { status: 202 });
      }
      if (!item) return notFound("CertificateNotFound");
      if (rest === "pending") {
        return Response.json({ id: `${id(vault, kind, name)}/pending`, status: "completed", target: id(vault, kind, name) });
      }
      if (rest === "policy") {
        if (method === "PATCH") item.extra.policy = { ...item.extra.policy, ...body };
        return Response.json(item.extra.policy);
      }
      const v = rest ? item.versions.find((x) => x.version === rest) : latest(item);
      if (!v) return notFound("CertificateNotFound");
      if (method === "GET") return Response.json(certBundle(vault, name, item, v));
      if (method === "PATCH") {
        v.body = { ...v.body, ...(body.tags !== undefined ? { tags: body.tags } : {}), attributes: attributes(body, v.body.attributes) };
        return Response.json(certBundle(vault, name, item, v));
      }
    }
    void extra;
    return Response.json({ error: { code: "BadRequest", message: `fake key vault: ${method} ${request.path}` } }, { status: 400 });
  };

  return { handle, stores, deleted };
};
