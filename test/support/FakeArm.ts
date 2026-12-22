import type { AccessToken, TokenCredential } from "@azure/core-auth";

/**
 * A tiny in-memory stand-in for Azure Resource Manager, for exercising the
 * Alchemy engine + this provider end to end without an Azure subscription.
 *
 * It stores PUT bodies by resource path (case-insensitively, as ARM does),
 * answers GET/PATCH/DELETE, and fills in the read-only fields the providers
 * read back. It proves the wiring (engine ⇄ provider ⇄ official SDK ⇄ HTTP),
 * not Azure's semantics: run `test/live` against a real subscription for those.
 */
export interface FakeArm {
  readonly url: string;
  readonly credential: TokenCredential;
  readonly subscriptionId: string;
  readonly tenantId: string;
  /** Stored resources, keyed by lower-cased ARM path. */
  readonly resources: Map<string, any>;
  /** Every mutating request seen: `PUT /subscriptions/...`. */
  readonly writes: string[];
  stop(): void;
}

const SUBSCRIPTION = "00000000-0000-4000-8000-000000000001";
const TENANT = "00000000-0000-4000-8000-000000000002";

const b64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

const fakeToken = () =>
  `${b64url({ alg: "none", typ: "JWT" })}.${b64url({ tid: TENANT, oid: "00000000-0000-4000-8000-000000000003" })}.sig`;

const notFound = (path: string) =>
  Response.json(
    { error: { code: "ResourceNotFound", message: `The resource '${path}' was not found.` } },
    { status: 404 },
  );

const uuid = () => crypto.randomUUID();

/** Read-only fields Azure computes, keyed by resource type. */
const enrich = (path: string, body: any) => {
  const segments = path.split("/").filter(Boolean);
  const name = segments.at(-1)!;
  const type = path.match(/providers\/([^/]+\/[^/]+)/i)?.[1] ?? "Microsoft.Resources/resourceGroups";
  const props = (body.properties ??= {});
  props.provisioningState ??= "Succeeded";
  const lowerType = path.toLowerCase();
  if (lowerType.includes("microsoft.managedidentity/userassignedidentities")) {
    props.principalId ??= uuid();
    props.clientId ??= uuid();
    props.tenantId ??= TENANT;
  } else if (lowerType.includes("microsoft.storage/storageaccounts") && !lowerType.includes("/blobservices/")) {
    props.primaryEndpoints = {
      blob: `https://${name}.blob.core.windows.net/`,
      queue: `https://${name}.queue.core.windows.net/`,
      table: `https://${name}.table.core.windows.net/`,
      file: `https://${name}.file.core.windows.net/`,
      dfs: `https://${name}.dfs.core.windows.net/`,
      web: `https://${name}.z13.web.core.windows.net/`,
    };
  } else if (lowerType.includes("microsoft.keyvault/vaults")) {
    props.vaultUri = `https://${name}.vault.azure.net/`;
  } else if (lowerType.includes("microsoft.web/sites")) {
    props.defaultHostName = `${name}.azurewebsites.net`;
    if (String(body.identity?.type ?? "").includes("SystemAssigned")) body.identity.principalId ??= uuid();
  } else if (lowerType.includes("microsoft.app/managedenvironments")) {
    props.defaultDomain = `${name}.eastus.azurecontainerapps.io`;
    props.staticIp = "20.0.0.1";
  } else if (lowerType.includes("microsoft.app/containerapps")) {
    if (props.configuration?.ingress) props.configuration.ingress.fqdn = `${name}.eastus.azurecontainerapps.io`;
    props.latestRevisionName = `${name}--${Math.random().toString(36).slice(2, 9)}`;
  } else if (lowerType.includes("microsoft.servicebus/namespaces") && !lowerType.includes("/queues/")) {
    props.serviceBusEndpoint = `https://${name}.servicebus.windows.net:443/`;
  } else if (lowerType.includes("microsoft.documentdb/databaseaccounts")) {
    props.documentEndpoint = `https://${name}.documents.azure.com:443/`;
  }
  return { ...body, id: path, name, type };
};

/** Full ARM type of a resource path: `Microsoft.Sql/servers/databases`, lower-cased. */
const armType = (path: string) => {
  const segments = path.split("/").filter(Boolean);
  const at = segments.findIndex((s) => s.toLowerCase() === "providers");
  if (at < 0) return undefined;
  const rest = segments.slice(at + 1);
  return [rest[0], ...rest.slice(1).filter((_, i) => i % 2 === 0)].join("/").toLowerCase();
};

const deepMerge = (target: any, patch: any): any => {
  if (typeof target !== "object" || target === null || Array.isArray(patch)) return patch;
  if (typeof patch !== "object" || patch === null) return patch;
  const out = { ...target };
  for (const [k, v] of Object.entries(patch)) out[k] = k === "tags" ? v : deepMerge(target[k], v);
  return out;
};

export interface FakeArmOptions {
  /**
   * Fill in read-only fields for resource types the built-in `enrich` doesn't
   * know (wire format: `body.properties.*`). Called after the built-in one.
   */
  readonly enrich?: (path: string, body: any) => void;
  /**
   * Handle a request before the generic store does (custom sub-resources,
   * POST actions). Return `undefined` to fall through.
   */
  readonly handle?: (
    request: { method: string; path: string; body: any; headers: Headers },
    resources: Map<string, any>,
  ) => Response | undefined;
}

export const startFakeArm = (options: FakeArmOptions = {}): FakeArm => {
  // Trust the self-signed test certificate in this (test) process only.
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  const resources = new Map<string, any>();
  const writes: string[] = [];

  const server = Bun.serve({
    port: 0,
    // The Azure SDK only sends bearer tokens over HTTPS: serve a self-signed
    // localhost certificate (test-only; see test/support/tls).
    tls: {
      cert: Bun.file(new URL("./tls/localhost.crt", import.meta.url)),
      key: Bun.file(new URL("./tls/localhost.key", import.meta.url)),
    },
    async fetch(request) {
      const url = new URL(request.url);
      const path = decodeURIComponent(url.pathname).replace(/\/$/, "");
      const key = path.toLowerCase();
      const method = request.method;
      const body = ["PUT", "PATCH", "POST"].includes(method) ? await request.json().catch(() => ({})) : undefined;
      // Read-only POSTs (list keys, settings, credentials) aren't writes.
      const readOnlyPost = method === "POST" && /\/(list[a-z]*|sharedKeys)$/i.test(path);
      if (method !== "GET" && !readOnlyPost) writes.push(`${method} ${path}`);

      const custom = options.handle?.({ method, path, body, headers: request.headers }, resources);
      if (custom !== undefined) return custom;

      // Resource provider registration.
      const provider = path.match(/^\/subscriptions\/[^/]+\/providers\/([^/]+)(\/register)?$/i);
      if (provider) {
        return Response.json({ id: path, namespace: provider[1], registrationState: "Registered" });
      }

      // App Service configuration sub-resources.
      if (key.endsWith("/config/appsettings/list") && method === "POST") {
        return Response.json(resources.get(key.replace(/\/list$/, "")) ?? { properties: {} });
      }
      if (key.endsWith("/config/appsettings") && method === "PUT") {
        resources.set(key, { id: path, name: "appsettings", properties: body.properties ?? {} });
        return Response.json(resources.get(key));
      }
      if (key.endsWith("/config/web") && method === "GET") {
        const site = resources.get(key.replace(/\/config\/web$/, ""));
        if (!site) return notFound(path);
        return Response.json({ id: path, name: "web", properties: site.properties?.siteConfig ?? {} });
      }

      // Subscription-wide listings: resource groups, and `resources` by type.
      if (method === "GET" && /^\/subscriptions\/[^/]+\/resourcegroups$/.test(key)) {
        const groups = [...resources.entries()]
          .filter(([k]) => /^\/subscriptions\/[^/]+\/resourcegroups\/[^/]+$/.test(k))
          .map(([, v]) => v);
        return Response.json({ value: groups });
      }
      if (method === "GET" && /^\/subscriptions\/[^/]+\/resources$/.test(key)) {
        const wanted = url.searchParams.get("$filter")?.match(/resourceType eq '([^']+)'/)?.[1]?.toLowerCase();
        const value = [...resources.values()].filter((r) => armType(r.id) === wanted);
        return Response.json({ value });
      }
      // A collection GET (e.g. `.../agentPools`): the stored resources one level down,
      // or an empty list when the parent exists.
      if (method === "GET" && !resources.has(key)) {
        const depth = key.split("/").length + 1;
        const children = [...resources.entries()]
          .filter(([k]) => k.startsWith(`${key}/`) && k.split("/").length === depth)
          .map(([, v]) => v);
        const parent = key.split("/").slice(0, -1).join("/");
        if (children.length > 0 || (key.split("/").length % 2 === 0 && resources.has(parent) && armType(key) !== undefined))
          return Response.json({ value: children });
      }

      switch (method) {
        case "GET": {
          const found = resources.get(key);
          return found ? Response.json(found) : notFound(path);
        }
        case "PUT": {
          const existing = resources.get(key);
          const stored = enrich(path, existing ? deepMerge(existing, body) : body);
          options.enrich?.(path, stored);
          resources.set(key, stored);
          return Response.json(stored, { status: 200 });
        }
        case "PATCH": {
          const existing = resources.get(key);
          if (!existing) return notFound(path);
          const stored = enrich(path, deepMerge(existing, body));
          options.enrich?.(path, stored);
          resources.set(key, stored);
          return Response.json(stored);
        }
        case "DELETE": {
          const deleted = resources.get(key);
          if (!deleted) return new Response(null, { status: 204 });
          // Deleting a parent (a resource group, an account) deletes its children.
          for (const k of [...resources.keys()]) if (k === key || k.startsWith(`${key}/`)) resources.delete(k);
          // Some services (Container Instances) answer with the deleted resource.
          return Response.json(deleted, { status: 200 });
        }
        default:
          return Response.json({ error: { code: "NotImplemented", message: `${method} ${path}` } }, { status: 501 });
      }
    },
  });

  const credential: TokenCredential = {
    getToken: async (): Promise<AccessToken> => ({
      token: fakeToken(),
      expiresOnTimestamp: Date.now() + 3600_000,
    }),
  };

  return {
    url: `https://localhost:${server.port}`,
    credential,
    subscriptionId: SUBSCRIPTION,
    tenantId: TENANT,
    resources,
    writes,
    stop: () => server.stop(true),
  };
};
