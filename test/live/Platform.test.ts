/**
 * Live tests of the wider resource set against a real subscription, sized
 * for minimal cost: the cheapest SKUs, nothing left running. Each test
 * deploys a stack, force-redeploys it unchanged (every reconcile re-runs
 * against live state) and asserts that Azure saw ZERO write requests (the
 * drift check fakes can't do), then destroys it and
 * checks its resource group is gone.
 *
 *   AZURE_TOKEN_CREDENTIALS=AzureCliCredential ALCHEMY_AZURE_LIVE=1 \
 *   AZURE_SUBSCRIPTION_ID=... AZURE_LOCATION=eastus2 \
 *   bun test test/live/Platform.test.ts --timeout 3600000 -t network
 *
 * `AZURE_TOKEN_CREDENTIALS` pins `DefaultAzureCredential` to `az login` on
 * machines that also have a managed identity (Azure VMs).
 */
import { ResourceManagementClient } from "@azure/arm-resources";
import type { PipelinePolicy } from "@azure/core-rest-pipeline";
import { DefaultAzureCredential } from "@azure/identity";
import * as Test from "@alchemy.run/test/Bun";
import * as Nuke from "alchemy/Nuke";
import * as Output from "alchemy/Output";
import { expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { State } from "alchemy/State/State";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schedule from "effect/Schedule";
import * as Azure from "../../src/index.ts";

const enabled = process.env.ALCHEMY_AZURE_LIVE === "1" && !!process.env.AZURE_SUBSCRIPTION_ID;
const subscriptionId = process.env.AZURE_SUBSCRIPTION_ID ?? "";
const location = process.env.AZURE_LOCATION ?? "eastus2";
const credential = new DefaultAzureCredential();

/** Non-GET requests Azure received, minus read-only POSTs (list keys/credentials/settings). */
const writes: string[] = [];
const recorder: PipelinePolicy = {
  name: "alchemyLiveWriteRecorder",
  sendRequest: (request, next) => {
    const path = new URL(request.url).pathname;
    const readOnlyPost = request.method === "POST" && /\/(list[a-z]*|register|sharedKeys)$/i.test(path);
    if (request.method !== "GET" && !readOnlyPost) {
      writes.push(`${request.method} ${path}`);
      // Debugging aid: ALCHEMY_LIVE_DUMP=<file> appends every write with its body.
      if (process.env.ALCHEMY_LIVE_DUMP) {
        appendFileSync(process.env.ALCHEMY_LIVE_DUMP, `${request.method} ${request.url}\n${request.body ?? ""}\n\n`);
      }
    }
    return next(request);
  },
};

const providers = Azure.providers().pipe(
  Layer.provide(
    Azure.fromCredential(credential, {
      subscriptionId,
      location,
      additionalPolicies: [{ policy: recorder, position: "perCall" }],
    }),
  ),
);

const { test } = Test.make({ providers });

const resources = new ResourceManagementClient(credential, subscriptionId);
const groupExists = (name: string) =>
  Effect.promise(() =>
    resources.resourceGroups.get(name).then(
      () => true,
      (e: { statusCode?: number }) => (e.statusCode === 404 ? false : Promise.reject(e)),
    ),
  );

/**
 * deploy → identical redeploy with zero writes → destroy → group gone.
 * `check` runs on the first deploy's outputs.
 */
const lifecycle = (
  stack: {
    deploy: (p: any, options?: { force?: boolean }) => Effect.Effect<any, any, any>;
    destroy: () => Effect.Effect<any, any, any>;
  },
  program: Effect.Effect<{ resourceGroup: unknown }, any, any>,
  check: (out: any) => void = () => {},
) =>
  Effect.gen(function* () {
    yield* stack.destroy();
    const out = yield* stack.deploy(program);
    check(out);
    expect(yield* groupExists(out.resourceGroup)).toBe(true);

    // Forced redeploy: every provider re-runs reconcile, observes live Azure state and must
    // find nothing to change. Perpetual diffs (casing, defaults, normalization) show up here.
    writes.length = 0;
    yield* stack.deploy(program, { force: true });
    expect(writes).toEqual([]);

    yield* stack.destroy();
    expect(yield* groupExists(out.resourceGroup)).toBe(false);
  }).pipe(
    // Never leave billable resources behind: on any failure, destroy what was created.
    Effect.onError(() => stack.destroy().pipe(Effect.ignore)),
  );

// Generated once per run: a new value on each deploy would (correctly) rotate the password.
const sqlPassword = `Aa1!${randomBytes(12).toString("base64url")}`;
const pgPassword = `Aa1!${randomBytes(12).toString("base64url")}`;

test.provider.skipIf(!enabled)(
  "network: vnet, subnets, nsg, nat gateway, private endpoint and dns",
  (stack) =>
    lifecycle(
      stack,
      Effect.gen(function* () {
        const group = yield* Azure.Resources.ResourceGroup("rg");
        const resourceGroup = group.resourceGroupName;
        const vnet = yield* Azure.Network.VirtualNetwork("vnet", { resourceGroup, addressPrefixes: ["10.42.0.0/16"] });
        const nsg = yield* Azure.Network.NetworkSecurityGroup("nsg", {
          resourceGroup,
          securityRules: [
            {
              name: "allow-https",
              priority: 100,
              direction: "Inbound",
              access: "Allow",
              protocol: "Tcp",
              sourceAddressPrefixes: ["Internet"],
              destinationPortRanges: ["443"],
            },
            {
              name: "allow-ssh-office",
              priority: 110,
              direction: "Inbound",
              access: "Allow",
              protocol: "Tcp",
              sourceAddressPrefixes: ["203.0.113.0/24", "198.51.100.0/24"],
              destinationPortRanges: ["22", "2222"],
            },
          ],
        });
        const ip = yield* Azure.Network.PublicIPAddress("ip", { resourceGroup });
        const nat = yield* Azure.Network.NatGateway("nat", { resourceGroup, publicIpAddressIds: [ip.publicIpAddressId] });
        const apps = yield* Azure.Network.Subnet("apps", {
          resourceGroup,
          virtualNetwork: vnet.virtualNetworkName,
          addressPrefix: "10.42.0.0/23",
          delegations: ["Microsoft.App/environments"],
          networkSecurityGroupId: nsg.networkSecurityGroupId,
          natGatewayId: nat.natGatewayId,
          serviceEndpoints: ["Microsoft.Storage"],
          defaultOutboundAccess: false,
        });
        const endpoints = yield* Azure.Network.Subnet("endpoints", {
          resourceGroup,
          virtualNetwork: vnet.virtualNetworkName,
          addressPrefix: "10.42.2.0/24",
        });
        const account = yield* Azure.Storage.StorageAccount("data", { resourceGroup });
        const zone = yield* Azure.Network.PrivateDnsZone("dns", { resourceGroup, name: "privatelink.blob.core.windows.net" });
        yield* Azure.Network.PrivateDnsZoneLink("dns-link", {
          resourceGroup,
          zone: zone.name,
          virtualNetworkId: vnet.virtualNetworkId,
        });
        const pe = yield* Azure.Network.PrivateEndpoint("pe", {
          resourceGroup,
          subnetId: endpoints.subnetId,
          privateLinkServiceId: account.storageAccountId,
          groupIds: ["blob"],
          privateDnsZoneIds: [zone.privateDnsZoneId],
        });
        return { resourceGroup, ip: ip.ipAddress, apps: apps.subnetId, peIps: pe.ipAddresses };
      }),
      (out) => {
        expect(out.ip).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
        expect(out.peIps[0]).toMatch(/^10\.42\.2\./);
      },
    ),
  { timeout: 3_600_000 },
);

test.provider.skipIf(!enabled)(
  "data: sql serverless, postgres flexible, event hubs, service bus, cosmos serverless",
  (stack) =>
    lifecycle(
      stack,
      Effect.gen(function* () {
        const group = yield* Azure.Resources.ResourceGroup("rg");
        const resourceGroup = group.resourceGroupName;
        const sql = yield* Azure.Sql.Server("sql", {
          resourceGroup,
          administratorLogin: "sqladmin",
          administratorLoginPassword: Redacted.make(sqlPassword),
        });
        yield* Azure.Sql.Database("sqldb", { resourceGroup, server: sql.serverName });
        yield* Azure.Sql.FirewallRule("sql-azure", { resourceGroup, server: sql.serverName, startIpAddress: "0.0.0.0" });
        const pg = yield* Azure.PostgreSQL.Server("pg", {
          resourceGroup,
          // Burstable SKUs are capacity-restricted per subscription in some regions (SkuNotAvailable).
          location: process.env.AZURE_LIVE_POSTGRES_LOCATION ?? location,
          administratorLogin: "pgadmin",
          administratorLoginPassword: Redacted.make(pgPassword),
        });
        yield* Azure.PostgreSQL.Database("pgdb", { resourceGroup, server: pg.serverName });
        yield* Azure.PostgreSQL.FirewallRule("pg-azure", { resourceGroup, server: pg.serverName, startIpAddress: "0.0.0.0" });
        const eh = yield* Azure.EventHubs.Namespace("eh", { resourceGroup, capacity: 1 });
        const hub = yield* Azure.EventHubs.EventHub("hub", {
          resourceGroup,
          namespace: eh.namespaceName,
          partitionCount: 2,
        });
        yield* Azure.EventHubs.ConsumerGroup("cg", {
          resourceGroup,
          namespace: eh.namespaceName,
          eventHub: hub.eventHubName,
        });
        const sb = yield* Azure.ServiceBus.Namespace("sb", { resourceGroup });
        yield* Azure.ServiceBus.Queue("q", { resourceGroup, namespace: sb.namespaceName });
        const cosmos = yield* Azure.CosmosDB.DatabaseAccount("cosmos", { resourceGroup });
        return {
          resourceGroup,
          sqlHost: sql.fullyQualifiedDomainName,
          pgHost: pg.fullyQualifiedDomainName,
          ehHost: eh.fullyQualifiedNamespace,
          cosmos: cosmos.documentEndpoint,
        };
      }),
      (out) => {
        expect(out.sqlHost).toEndWith(".database.windows.net");
        expect(out.pgHost).toEndWith(".postgres.database.azure.com");
        expect(out.ehHost).toEndWith(".servicebus.windows.net");
        expect(out.cosmos).toStartWith("https://");
      },
    ),
  { timeout: 3_600_000 },
);

test.provider.skipIf(!enabled)(
  "compute: functions flex, container apps, app service, container registry",
  (stack) =>
    lifecycle(
      stack,
      Effect.gen(function* () {
        const group = yield* Azure.Resources.ResourceGroup("rg");
        const resourceGroup = group.resourceGroupName;
        const identity = yield* Azure.ManagedIdentity.UserAssignedIdentity("fn-identity", { resourceGroup });
        const account = yield* Azure.Storage.StorageAccount("fnstore", { resourceGroup, allowSharedKeyAccess: false });
        const packages = yield* Azure.Storage.BlobContainer("packages", {
          resourceGroup,
          storageAccount: account.storageAccountName,
        });
        yield* Azure.Authorization.RoleAssignment("fn-storage", {
          scope: account.storageAccountId,
          roleDefinitionId: Azure.Authorization.BuiltInRole.StorageBlobDataOwner,
          principalId: identity.principalId,
          principalType: "ServicePrincipal",
        });
        const flex = yield* Azure.Functions.FlexConsumptionPlan("flex", { resourceGroup });
        const fn = yield* Azure.Functions.FunctionApp("fn", {
          resourceGroup,
          serverFarmId: flex.appServicePlanId,
          runtime: { name: "node", version: "22" },
          storage: {
            accountName: account.storageAccountName,
            deploymentContainerUrl: Output.interpolate`${account.primaryEndpoints.blob}${packages.containerName}`,
            identity: { userAssignedIdentityId: identity.identityId, clientId: identity.clientId },
          },
          appSettings: { GREETING: "hello" },
        });
        const env = yield* Azure.ContainerApps.ManagedEnvironment("env", { resourceGroup });
        const app = yield* Azure.ContainerApps.ContainerApp("app", {
          resourceGroup,
          environmentId: env.environmentId,
          containers: [{ image: "mcr.microsoft.com/k8se/quickstart:latest", env: { MODE: "live", TOKEN: { secretRef: "token" } } }],
          ingress: { targetPort: 80 },
          secrets: { token: Redacted.make("s3cret") },
        });
        const plan = yield* Azure.Web.AppServicePlan("plan", { resourceGroup });
        const web = yield* Azure.Web.WebApp("web", {
          resourceGroup,
          serverFarmId: plan.appServicePlanId,
          appSettings: { GREETING: "hello" },
        });
        const registry = yield* Azure.ContainerRegistry.Registry("acr", { resourceGroup });
        return { resourceGroup, fn: fn.url, app: app.url, web: web.url, acr: registry.loginServer };
      }),
      (out) => {
        expect(out.fn).toMatch(/^https:\/\/.+\.azurewebsites\.net$/);
        expect(out.app).toStartWith("https://");
        expect(out.web).toMatch(/^https:\/\/.+\.azurewebsites\.net$/);
        expect(out.acr).toEndWith(".azurecr.io");
      },
    ),
  { timeout: 3_600_000 },
);

test.provider.skipIf(!enabled)(
  "aks: cluster, scale-to-zero pool, acr pull, workload identity",
  (stack) =>
    lifecycle(
      stack,
      Effect.gen(function* () {
        const group = yield* Azure.Resources.ResourceGroup("rg");
        const resourceGroup = group.resourceGroupName;
        const registry = yield* Azure.ContainerRegistry.Registry("acr", { resourceGroup });
        const cluster = yield* Azure.ContainerService.ManagedCluster("aks", {
          resourceGroup,
          systemPool: { vmSize: "Standard_B2s", count: 1 },
          autoUpgrade: { channel: "none" },
        });
        // Autoscaling from zero: no nodes, no cost.
        yield* Azure.ContainerService.AgentPool("user", {
          resourceGroup,
          cluster: cluster.clusterName,
          vmSize: "Standard_B2s",
          minCount: 0,
          maxCount: 1,
        });
        yield* Azure.Authorization.RoleAssignment("acr-pull", {
          scope: registry.registryId,
          roleDefinitionId: Azure.Authorization.BuiltInRole.AcrPull,
          principalId: cluster.kubeletIdentity.objectId,
          principalType: "ServicePrincipal",
        });
        const identity = yield* Azure.ManagedIdentity.UserAssignedIdentity("workload", { resourceGroup });
        yield* Azure.ManagedIdentity.FederatedIdentityCredential("workload-sa", {
          resourceGroup,
          identityName: identity.name,
          issuer: cluster.oidcIssuerUrl,
          subject: "system:serviceaccount:default:api",
        });
        return {
          resourceGroup,
          fqdn: cluster.fqdn,
          oidc: cluster.oidcIssuerUrl,
          kubeConfig: cluster.kubeConfig,
        };
      }),
      (out) => {
        expect(out.fqdn).toContain(".azmk8s.io");
        expect(out.oidc).toStartWith("https://");
        expect(Redacted.value(out.kubeConfig as Redacted.Redacted<string>)).toContain("apiVersion");
      },
    ),
  { timeout: 3_600_000 },
);

/**
 * Three web apps on one App Service plan, created and then updated in
 * parallel (sites on a plan share a "webspace" that Azure modifies one
 * operation at a time), then torn down through `alchemy unsafe nuke`'s own
 * list + delete instead of the stack: it must list only Alchemy-owned
 * resources and delete them with no stack state.
 */
test.provider.skipIf(!enabled)(
  "webplan+nuke: sites sharing a plan, then nuke",
  (stack) => {
    const program = (runtime: string, greeting: string) =>
      Effect.gen(function* () {
        const group = yield* Azure.Resources.ResourceGroup("rg");
        const resourceGroup = group.resourceGroupName;
        const plan = yield* Azure.Web.AppServicePlan("plan", { resourceGroup });
        const sites = yield* Effect.forEach(["a", "b", "c"], (id) =>
          Azure.Web.WebApp(`site-${id}`, {
            resourceGroup,
            serverFarmId: plan.appServicePlanId,
            linuxFxVersion: runtime,
            appSettings: { GREETING: `${greeting}-${id}` },
          }),
        );
        const vnet = yield* Azure.Network.VirtualNetwork("vnet", { resourceGroup, addressPrefixes: ["10.43.0.0/16"] });
        const zone = yield* Azure.Network.PrivateDnsZone("zone", {
          resourceGroup,
          name: "privatelink.blob.core.windows.net",
        });
        yield* Azure.Network.PrivateDnsZoneLink("link", {
          resourceGroup,
          zone: zone.name,
          virtualNetworkId: vnet.virtualNetworkId,
        });
        return { resourceGroup, plan: plan.name, sites: sites.map((s) => s.name) };
      });

    return Effect.gen(function* () {
      yield* stack.destroy();
      const out = yield* stack.deploy(program("NODE|20-lts", "hello"));
      expect(yield* groupExists(out.resourceGroup)).toBe(true);

      writes.length = 0;
      yield* stack.deploy(program("NODE|20-lts", "hello"), { force: true });
      expect(writes).toEqual([]);

      // Every site changes at once.
      const updated = yield* stack.deploy(program("NODE|22-lts", "hi"));
      expect(updated.sites).toEqual(out.sites);

      const owned = yield* Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(providers);
          const scan = yield* Nuke.list({ context, mode: "live" });
          expect(scan.failures).toEqual([]);
          const groups = scan.resources
            .filter((r) => r.providerId === "Azure.Resources.ResourceGroup")
            .map((r) => r.attributes.name);
          // Only Alchemy-owned groups: none of the subscription's own.
          expect(groups).toEqual([out.resourceGroup]);
          const ours = scan.resources.filter(
            (r) => r.attributes.name === out.resourceGroup || r.attributes.resourceGroup === out.resourceGroup,
          );
          const types = ours.map((r) => r.providerId).sort();
          expect(types).toEqual(
            [
              "Azure.Network.PrivateDnsZone",
              "Azure.Network.PrivateDnsZoneLink",
              "Azure.Network.VirtualNetwork",
              "Azure.Resources.ResourceGroup",
              "Azure.Web.AppServicePlan",
              "Azure.Web.WebApp",
              "Azure.Web.WebApp",
              "Azure.Web.WebApp",
            ].sort(),
          );
          const result = yield* Nuke.destroy({
            targets: ours,
            context,
            strategy: { type: "coordinated" },
            timeoutSeconds: 1800,
          });
          expect(result.failed.map((f) => f.failure.message)).toEqual([]);
          expect(result.held).toEqual([]);
          return ours.length;
        }),
      );
      expect(owned).toBe(8);
      expect(yield* groupExists(out.resourceGroup)).toBe(false);
      // The stack's state is now stale: destroying it finds nothing left and succeeds.
      yield* stack.destroy();
    }).pipe(Effect.onError(() => stack.destroy().pipe(Effect.ignore)));
  },
);

/** A throwaway ed25519 public key in OpenSSH format (the VM is never logged into). */
const sshPublicKey = () => {
  const { publicKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const str = (b: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(b.length);
    return Buffer.concat([len, b]);
  };
  return `ssh-ed25519 ${Buffer.concat([str(Buffer.from("ssh-ed25519")), str(raw)]).toString("base64")} alchemy-live-test`;
};

test.provider.skipIf(!enabled)(
  "more: vm, ai services, static web app, acr image on container instances",
  (stack) => {
    const context = mkdtempSync(join(tmpdir(), "alchemy-image-"));
    writeFileSync(
      join(context, "Dockerfile"),
      "FROM mcr.microsoft.com/azuredocs/aci-helloworld\nLABEL org.opencontainers.image.title=alchemy-live\n",
    );
    const key = sshPublicKey();
    return lifecycle(
      stack,
      Effect.gen(function* () {
        const group = yield* Azure.Resources.ResourceGroup("rg");
        const resourceGroup = group.resourceGroupName;

        const vnet = yield* Azure.Network.VirtualNetwork("vnet", { resourceGroup, addressPrefixes: ["10.44.0.0/16"] });
        const subnet = yield* Azure.Network.Subnet("vms", {
          resourceGroup,
          virtualNetwork: vnet.name,
          addressPrefix: "10.44.1.0/24",
        });
        const vm = yield* Azure.Compute.VirtualMachine("vm", {
          resourceGroup,
          subnetId: subnet.subnetId,
          sshPublicKey: key,
          osDiskType: "Standard_LRS",
          userData: "hello",
          identity: { systemAssigned: true },
        });

        const ai = yield* Azure.CognitiveServices.Account("ai", {
          resourceGroup,
          disableLocalAuth: true,
          purgeOnDelete: true,
        });
        const chat = yield* Azure.CognitiveServices.Deployment("chat", {
          resourceGroup,
          account: ai.name,
          name: "chat",
          model: { name: "gpt-5-mini", version: "2025-08-07" },
          sku: { name: "GlobalStandard", capacity: 1 },
        });

        const site = yield* Azure.Web.StaticSite("site", { resourceGroup, appSettings: { GREETING: "hi" } });

        const registry = yield* Azure.ContainerRegistry.Registry("acr", { resourceGroup });
        const image = yield* Azure.ContainerRegistry.Image("hello", {
          loginServer: registry.loginServer,
          repository: "hello",
          context,
        });
        const puller = yield* Azure.ManagedIdentity.UserAssignedIdentity("puller", { resourceGroup });
        yield* Azure.Authorization.RoleAssignment("puller-acrpull", {
          scope: registry.registryId,
          roleDefinitionId: Azure.Authorization.BuiltInRole.AcrPull,
          principalId: puller.principalId,
          principalType: "ServicePrincipal",
        });
        const aci = yield* Azure.ContainerInstance.ContainerGroup("aci", {
          resourceGroup,
          containers: [
            {
              name: "web",
              image: image.imageRef,
              cpu: 0.5,
              memoryInGB: 0.5,
              ports: [80],
              env: { GREETING: "hi", TOKEN: Redacted.make("s3cret") },
            },
          ],
          identity: { userAssigned: [puller.identityId] },
          registry: { server: registry.loginServer, identity: puller.identityId },
          publicIp: true,
        });

        return {
          resourceGroup,
          vmId: vm.vmId,
          privateIp: vm.privateIpAddress,
          endpoint: ai.endpoint,
          model: chat.modelVersion,
          siteUrl: site.url,
          token: site.deploymentToken,
          imageRef: image.imageRef,
          aciIp: aci.ipAddress,
        };
      }),
      (out) => {
        expect(out.vmId).toMatch(/^[0-9a-f-]{36}$/);
        expect(out.privateIp).toMatch(/^10\.44\.1\./);
        expect(out.endpoint).toMatch(/^https:\/\/.+\.cognitiveservices\.azure\.com\/$/);
        expect(out.model).toBe("2025-08-07");
        expect(out.siteUrl).toMatch(/\.azurestaticapps\.net$/);
        expect(Redacted.value(out.token as Redacted.Redacted<string>).length).toBeGreaterThan(20);
        expect(out.imageRef).toMatch(/\.azurecr\.io\/hello@sha256:[0-9a-f]{64}$/);
        expect(out.aciIp).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
      },
    ).pipe(Effect.ensuring(Effect.sync(() => rmSync(context, { recursive: true, force: true }))));
  },
);

/**
 * The Azure Blob state store against a real account with Entra ID auth:
 * an Alchemy stack creates the account and grants the deploying identity
 * Storage Blob Data Contributor, then the store is exercised directly.
 */
test.provider.skipIf(!enabled)("state: azure blob state store with entra id", (stack) =>
  Effect.gen(function* () {
    yield* stack.destroy();
    const token = yield* Effect.promise(() => credential.getToken("https://management.azure.com/.default"));
    const me = JSON.parse(Buffer.from(token!.token.split(".")[1]!, "base64url").toString()).oid as string;
    const out = yield* stack.deploy(
      Effect.gen(function* () {
        const group = yield* Azure.Resources.ResourceGroup("rg");
        const account = yield* Azure.Storage.StorageAccount("state", {
          resourceGroup: group.resourceGroupName,
          allowSharedKeyAccess: false,
        });
        yield* Azure.Authorization.RoleAssignment("me-writes-state", {
          scope: account.storageAccountId,
          roleDefinitionId: Azure.Authorization.BuiltInRole.StorageBlobDataContributor,
          principalId: me,
        });
        return { resourceGroup: group.resourceGroupName, account: account.storageAccountName };
      }),
    );

    const store = (prefix: string) =>
      Layer.build(Azure.blobState({ account: out.account, credential, prefix })).pipe(
        Effect.flatMap((ctx) => Context.get(ctx, State)),
      );
    const row = (id: string) =>
      ({ status: "created", logicalId: id, fqn: id, instanceId: "x", resourceType: "T", props: {}, attr: { id }, providerVersion: 0, bindings: [], downstream: [] }) as any;

    const result = yield* Effect.scoped(
      Effect.gen(function* () {
        const state = yield* store("live");
        // A new role assignment takes a few minutes to reach the data plane.
        yield* state.set({ stack: "app", stage: "dev", fqn: "a", value: row("a") }).pipe(
          Effect.retry({ while: (e) => e.http?.status === 403, schedule: Schedule.spaced("15 seconds"), times: 24 }),
        );
        yield* state.set({ stack: "app", stage: "dev", fqn: "ns/b", value: row("ns/b") });
        yield* state.setOutput({ stack: "app", stage: "dev", value: { ok: true } });
        // A second store on the same stage is locked out while the first holds the lease.
        const rival = yield* store("live");
        const blocked = yield* rival
          .set({ stack: "app", stage: "dev", fqn: "c", value: row("c") })
          .pipe(Effect.match({ onFailure: () => true, onSuccess: () => false }));
        return {
          blocked,
          fqns: [...(yield* state.list({ stack: "app", stage: "dev" }))].sort(),
          a: yield* state.get({ stack: "app", stage: "dev", fqn: "a" }),
          output: yield* state.getOutput({ stack: "app", stage: "dev" }),
        };
      }).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
    );
    expect(result.blocked).toBe(true);
    expect(result.fqns).toEqual(["a", "ns/b"]);
    expect(result.a).toMatchObject({ attr: { id: "a" } });
    expect(result.output).toEqual({ ok: true });

    yield* stack.destroy();
    expect(yield* groupExists(out.resourceGroup)).toBe(false);
  }).pipe(Effect.onError(() => stack.destroy().pipe(Effect.ignore))),
);

test.provider.skipIf(!enabled)(
  "observe: log analytics, app insights, logged container apps env, cosmos data plane",
  (stack) =>
    lifecycle(
      stack,
      Effect.gen(function* () {
        const group = yield* Azure.Resources.ResourceGroup("rg");
        const resourceGroup = group.resourceGroupName;

        const logs = yield* Azure.Monitor.LogAnalyticsWorkspace("logs", {
          resourceGroup,
          dailyQuotaGb: 0.1,
          purgeOnDelete: true,
        });
        const insights = yield* Azure.Monitor.ApplicationInsights("insights", {
          resourceGroup,
          workspaceId: logs.workspaceId,
        });
        const env = yield* Azure.ContainerApps.ManagedEnvironment("env", {
          resourceGroup,
          logAnalytics: { customerId: logs.customerId, sharedKey: logs.primarySharedKey },
        });

        const identity = yield* Azure.ManagedIdentity.UserAssignedIdentity("app", { resourceGroup });
        const cosmos = yield* Azure.CosmosDB.DatabaseAccount("cosmos", { resourceGroup });
        const db = yield* Azure.CosmosDB.SqlDatabase("db", { resourceGroup, account: cosmos.accountName });
        const orders = yield* Azure.CosmosDB.SqlContainer("orders", {
          resourceGroup,
          account: cosmos.accountName,
          database: db.name,
          partitionKey: "/customerId",
          defaultTtl: -1,
        });
        const grant = yield* Azure.CosmosDB.SqlRoleAssignment("app-data", {
          resourceGroup,
          account: cosmos.accountName,
          principalId: identity.principalId,
          scope: Output.interpolate`/dbs/${db.name}`,
        });

        return {
          resourceGroup,
          customerId: logs.customerId,
          connectionString: insights.connectionString,
          env: env.environmentId,
          container: orders.name,
          grant: grant.roleAssignmentId,
        };
      }),
      (out) => {
        expect(out.customerId).toMatch(/^[0-9a-f-]{36}$/);
        expect(Redacted.value(out.connectionString as Redacted.Redacted<string>)).toMatch(/^InstrumentationKey=/);
        expect(out.grant).toMatch(/sqlRoleAssignments\//);
      },
    ),
);

// Generated once: a new key on each deploy would (correctly) replace the VM.
const netxKey = sshPublicKey();

// A public zone name nobody delegates to us: Azure DNS hosts it, its name servers answer for it.
const testZone = `lz${randomBytes(4).toString("hex")}.alchemy-provider-test.com`;

test.provider.skipIf(!enabled)(
  "netx: peering, routes, asg, load balancer + vm, private link, bastion, dns zones and records, resolver, front door (custom domains: afd-domain)",
  (stack) =>
    lifecycle(
      stack,
      Effect.gen(function* () {
        const group = yield* Azure.Resources.ResourceGroup("rg");
        const resourceGroup = group.resourceGroupName;

        const hub = yield* Azure.Network.VirtualNetwork("hub", { resourceGroup, addressPrefixes: ["10.50.0.0/16"] });
        const spoke = yield* Azure.Network.VirtualNetwork("spoke", { resourceGroup, addressPrefixes: ["10.51.0.0/16"] });
        const toSpoke = yield* Azure.Network.VirtualNetworkPeering("hub-to-spoke", {
          resourceGroup,
          virtualNetwork: hub.virtualNetworkName,
          remoteVirtualNetworkId: spoke.virtualNetworkId,
        });
        const toHub = yield* Azure.Network.VirtualNetworkPeering("spoke-to-hub", {
          resourceGroup,
          virtualNetwork: spoke.virtualNetworkName,
          remoteVirtualNetworkId: hub.virtualNetworkId,
          allowForwardedTraffic: true,
        });
        const routes = yield* Azure.Network.RouteTable("egress", {
          resourceGroup,
          routes: [
            { name: "to-hub-appliance", addressPrefix: "10.60.0.0/16", nextHopType: "VirtualAppliance", nextHopIpAddress: "10.50.4.4" },
            { name: "blackhole", addressPrefix: "192.0.2.0/24", nextHopType: "None" },
          ],
        });
        // An internal load balancer's members must share its network: the workloads live in the hub.
        const workloads = yield* Azure.Network.Subnet("workloads", {
          resourceGroup,
          virtualNetwork: hub.virtualNetworkName,
          addressPrefix: "10.50.1.0/24",
          routeTableId: routes.routeTableId,
          defaultOutboundAccess: false,
        });

        const web = yield* Azure.Network.ApplicationSecurityGroup("web", { resourceGroup });
        const nsg = yield* Azure.Network.NetworkSecurityGroup("web-nsg", {
          resourceGroup,
          securityRules: [
            {
              name: "lb-to-web",
              priority: 100,
              direction: "Inbound",
              access: "Allow",
              protocol: "Tcp",
              sourceAddressPrefixes: ["AzureLoadBalancer"],
              destinationApplicationSecurityGroupIds: [web.applicationSecurityGroupId],
              destinationPortRanges: ["80"],
            },
          ],
        });
        const lbSubnet = yield* Azure.Network.Subnet("lb", {
          resourceGroup,
          virtualNetwork: hub.virtualNetworkName,
          addressPrefix: "10.50.2.0/24",
          privateLinkServiceNetworkPolicies: "Disabled",
        });
        const lb = yield* Azure.Network.LoadBalancer("ilb", {
          resourceGroup,
          frontends: [{ name: "internal", subnetId: lbSubnet.subnetId, privateIpAddress: "10.50.2.10" }],
          backendPools: [{ name: "web" }],
          probes: [{ name: "http", protocol: "Http", port: 80, requestPath: "/" }],
          rules: [{ name: "http", frontend: "internal", backendPool: "web", probe: "http", frontendPort: 80, backendPort: 80 }],
        });
        const vm = yield* Azure.Compute.VirtualMachine("web-1", {
          resourceGroup,
          subnetId: workloads.subnetId,
          sshPublicKey: netxKey,
          networkSecurityGroupId: nsg.networkSecurityGroupId,
          loadBalancerBackendPoolIds: [lb.backendPoolIds.web],
          applicationSecurityGroupIds: [web.applicationSecurityGroupId],
        });
        const pls = yield* Azure.Network.PrivateLinkService("api-pls", {
          resourceGroup,
          loadBalancerFrontendIds: [lb.frontendIds.internal],
          subnetId: lbSubnet.subnetId,
        });
        const bastion = yield* Azure.Network.BastionHost("ssh", { resourceGroup, virtualNetworkId: hub.virtualNetworkId });

        const zone = yield* Azure.Network.DnsZone("zone", { resourceGroup, name: testZone });
        const www = yield* Azure.Network.DnsRecordSet("www", {
          resourceGroup,
          zone: zone.name,
          name: "www",
          type: "A",
          records: ["203.0.113.10"],
          ttl: 300,
        });
        yield* Azure.Network.DnsRecordSet("mx", {
          resourceGroup,
          zone: zone.name,
          name: "@",
          type: "MX",
          records: [{ preference: 10, exchange: `mail.${testZone}` }],
        });
        yield* Azure.Network.DnsRecordSet("txt", {
          resourceGroup,
          zone: zone.name,
          name: "@",
          type: "TXT",
          records: ["v=spf1 -all", "k".repeat(300)],
        });
        yield* Azure.Network.DnsRecordSet("caa", {
          resourceGroup,
          zone: zone.name,
          name: "@",
          type: "CAA",
          records: [{ flags: 0, tag: "issue", value: "digicert.com" }],
        });
        yield* Azure.Network.DnsRecordSet("alias", {
          resourceGroup,
          zone: zone.name,
          name: "edge",
          type: "CNAME",
          records: "example.net",
        });
        const internal = yield* Azure.Network.PrivateDnsZone("internal", { resourceGroup, name: `internal.${testZone}` });
        yield* Azure.Network.PrivateDnsZoneLink("internal-hub", {
          resourceGroup,
          zone: internal.name,
          virtualNetworkId: hub.virtualNetworkId,
        });
        const api = yield* Azure.Network.PrivateDnsRecordSet("api", {
          resourceGroup,
          zone: internal.name,
          name: "api",
          type: "A",
          records: [lb.frontendPrivateIpAddresses.internal],
        });

        const inSubnet = yield* Azure.Network.Subnet("dns-in", {
          resourceGroup,
          virtualNetwork: hub.virtualNetworkName,
          addressPrefix: "10.50.3.0/28",
          delegations: ["Microsoft.Network/dnsResolvers"],
        });
        const outSubnet = yield* Azure.Network.Subnet("dns-out", {
          resourceGroup,
          virtualNetwork: hub.virtualNetworkName,
          addressPrefix: "10.50.3.16/28",
          delegations: ["Microsoft.Network/dnsResolvers"],
        });
        const resolver = yield* Azure.Network.DnsResolver("dns", { resourceGroup, virtualNetworkId: hub.virtualNetworkId });
        const inbound = yield* Azure.Network.DnsResolverInboundEndpoint("in", {
          resourceGroup,
          dnsResolver: resolver.name,
          subnetId: inSubnet.subnetId,
        });
        const outbound = yield* Azure.Network.DnsResolverOutboundEndpoint("out", {
          resourceGroup,
          dnsResolver: resolver.name,
          subnetId: outSubnet.subnetId,
        });
        yield* Azure.Network.DnsForwardingRuleset("corp", {
          resourceGroup,
          outboundEndpointIds: [outbound.outboundEndpointId],
          rules: [{ name: "corp", domainName: "corp.contoso.com.", targets: [{ ipAddress: "192.168.0.10" }, { ipAddress: "192.168.0.11" }] }],
          virtualNetworkIds: [spoke.virtualNetworkId],
        });

        const fd = yield* Azure.FrontDoor.Profile("cdn", { resourceGroup });
        const endpoint = yield* Azure.FrontDoor.Endpoint("web-endpoint", { resourceGroup, profile: fd.name });
        const origins = yield* Azure.FrontDoor.OriginGroup("origins", {
          resourceGroup,
          profile: fd.name,
          origins: [
            { name: "primary", hostName: "www.example.com" },
            { name: "backup", hostName: "example.org", priority: 2 },
          ],
          healthProbe: { path: "/" },
        });
        yield* Azure.FrontDoor.Route("all", {
          resourceGroup,
          profile: fd.name,
          endpoint: endpoint.name,
          originGroupId: origins.originGroupId,
          caching: { compressContentTypes: ["text/html", "application/json"] },
        });

        return {
          resourceGroup,
          peerings: [toSpoke.peeringState, toHub.peeringState],
          vmIp: vm.privateIpAddress,
          alias: pls.alias,
          bastion: bastion.bastionHostId,
          nameServers: zone.nameServers,
          www: www.fqdn,
          api: api.fqdn,
          inboundIp: inbound.privateIpAddress,
          endpoint: endpoint.url,
        };
      }),
      (out) => {
        // A peering is Initiated until the other direction exists: only the second is Connected at creation.
        expect(out.peerings[1]).toBe("Connected");
        expect(out.vmIp).toMatch(/^10\.50\.1\./);
        expect(out.alias).toMatch(/privatelinkservice$/);
        expect(out.nameServers.length).toBeGreaterThan(0);
        expect(out.www).toBe(`www.${testZone}`);
        expect(out.inboundIp).toMatch(/^10\.50\.3\./);
        expect(out.endpoint).toMatch(/^https:\/\/.+\.azurefd\.net$/);
        console.log(`[netx] name servers ${out.nameServers.join(", ")}; endpoint ${out.endpoint}`);
      },
    ),
);

test.provider.skipIf(!enabled)(
  "afd-domain: front door custom domain on an azure dns zone",
  (stack) =>
    lifecycle(
      stack,
      Effect.gen(function* () {
        const group = yield* Azure.Resources.ResourceGroup("rg");
        const resourceGroup = group.resourceGroupName;
        const zone = yield* Azure.Network.DnsZone("zone", { resourceGroup, name: `d${testZone}` });
        const www = yield* Azure.Network.DnsRecordSet("www", {
          resourceGroup,
          zone: zone.name,
          name: "www",
          type: "A",
          records: ["203.0.113.10"],
        });
        const fd = yield* Azure.FrontDoor.Profile("cdn", { resourceGroup });
        const domain = yield* Azure.FrontDoor.CustomDomain("www-domain", {
          resourceGroup,
          profile: fd.name,
          hostName: www.fqdn,
          azureDnsZoneId: zone.dnsZoneId,
        });
        yield* Azure.Network.DnsRecordSet("www-validation", {
          resourceGroup,
          zone: zone.name,
          name: "_dnsauth.www",
          type: "TXT",
          records: [domain.validationToken],
          ttl: 300,
        });
        return { resourceGroup, token: domain.validationToken, state: domain.validationState };
      }),
      (out) => {
        expect(out.token.length).toBeGreaterThan(0);
        expect(out.state).toBe("Pending");
      },
    ),
);
