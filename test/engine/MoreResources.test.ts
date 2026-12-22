/**
 * Virtual machines, AI services accounts with model deployments, container
 * instances and static web apps through the real Alchemy engine and the
 * official SDK clients, against the in-memory fake ARM: create, an
 * identical forced redeploy that writes nothing, an in-place update, destroy.
 */
import * as Test from "@alchemy.run/test/Bun";
import { afterAll, expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Azure from "../../src/index.ts";
import { startFakeArm } from "../support/FakeArm.ts";

const arm = startFakeArm({
  enrich: (path, body) => {
    const lower = path.toLowerCase();
    const props = body.properties;
    if (/microsoft\.compute\/virtualmachines\/[^/]+$/.test(lower)) {
      props.vmId ??= crypto.randomUUID();
      // Azure never returns the admin password or custom data.
      if (props.osProfile) {
        delete props.osProfile.adminPassword;
        delete props.osProfile.customData;
      }
    } else if (/microsoft\.network\/networkinterfaces\/[^/]+$/.test(lower)) {
      for (const ip of props.ipConfigurations ?? []) ip.properties.privateIPAddress ??= "10.0.1.4";
    } else if (/microsoft\.cognitiveservices\/accounts\/[^/]+$/.test(lower)) {
      const sub = props.customSubDomainName ?? body.name;
      props.endpoint = `https://${sub}.cognitiveservices.azure.com/`;
      props.endpoints = { "OpenAI Language Model Instance API": `https://${sub}.openai.azure.com/` };
    } else if (/microsoft\.containerinstance\/containergroups\/[^/]+$/.test(lower)) {
      // Secure values are write-only.
      for (const c of props.containers ?? []) {
        for (const e of c.properties.environmentVariables ?? []) delete e.secureValue;
      }
      if (props.ipAddress) {
        props.ipAddress.ip ??= "20.1.2.3";
        if (props.ipAddress.dnsNameLabel) props.ipAddress.fqdn = `${props.ipAddress.dnsNameLabel}.eastus.azurecontainer.io`;
      }
    } else if (/microsoft\.web\/staticsites\/[^/]+$/.test(lower)) {
      props.defaultHostname ??= `happy-${body.name}.azurestaticapps.net`;
    }
  },
  handle: ({ method, path }, resources) => {
    const key = path.toLowerCase();
    if (method === "POST" && key.endsWith("/listsecrets")) {
      return Response.json({ properties: { apiKey: "deploy-token" } });
    }
    if (method === "POST" && key.endsWith("/listappsettings")) {
      return Response.json(resources.get(key.replace(/\/listappsettings$/, "/config/appsettings")) ?? { properties: {} });
    }
    return undefined;
  },
});
afterAll(() => arm.stop());

const { test } = Test.make({
  providers: Azure.providers().pipe(
    Layer.provide(
      Azure.fromCredential(arm.credential, {
        subscriptionId: arm.subscriptionId,
        resourceManagerEndpoint: arm.url,
        location: "eastus",
      }),
    ),
  ),
});

const program = (o: { size: string; capacity: number; greeting: string; secret: string; setting: string }) =>
  Effect.gen(function* () {
    const group = yield* Azure.Resources.ResourceGroup("rg");
    const resourceGroup = group.resourceGroupName;
    const vnet = yield* Azure.Network.VirtualNetwork("vnet", { resourceGroup, addressPrefixes: ["10.0.0.0/16"] });
    const subnet = yield* Azure.Network.Subnet("vms", {
      resourceGroup,
      virtualNetwork: vnet.name,
      addressPrefix: "10.0.1.0/24",
    });
    const vm = yield* Azure.Compute.VirtualMachine("vm", {
      resourceGroup,
      subnetId: subnet.subnetId,
      size: o.size,
      sshPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleKeyForTestsOnly test",
      customData: "#cloud-config\n",
      userData: o.greeting,
      identity: { systemAssigned: true },
    });

    const ai = yield* Azure.CognitiveServices.Account("ai", { resourceGroup, disableLocalAuth: true });
    const chat = yield* Azure.CognitiveServices.Deployment("chat", {
      resourceGroup,
      account: ai.name,
      name: "chat",
      model: { name: "gpt-4.1-nano", version: "2025-04-14" },
      sku: { capacity: o.capacity },
    });

    const aci = yield* Azure.ContainerInstance.ContainerGroup("aci", {
      resourceGroup,
      containers: [
        {
          name: "web",
          image: "mcr.microsoft.com/azuredocs/aci-helloworld",
          cpu: 0.5,
          memoryInGB: 0.5,
          ports: [80],
          env: { GREETING: o.greeting, TOKEN: Redacted.make(o.secret) },
        },
      ],
      publicIp: { dnsNameLabel: "alchemy-test-aci" },
    });

    const site = yield* Azure.Web.StaticSite("site", {
      resourceGroup,
      appSettings: { SETTING: o.setting },
    });

    return {
      vmId: vm.vmId,
      vmSize: vm.size,
      privateIp: vm.privateIpAddress,
      endpoint: ai.endpoint,
      model: chat.modelName,
      fqdn: aci.fqdn,
      siteUrl: site.url,
      token: site.deploymentToken,
    };
  });

const v1 = { size: "Standard_B2ats_v2", capacity: 1, greeting: "hello", secret: "s1", setting: "one" };

test.provider(
  "vm, ai services, container instances and static web apps",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const out = yield* stack.deploy(program(v1));
      expect(out.vmId).toMatch(/^[0-9a-f-]{36}$/);
      expect(out.privateIp).toBe("10.0.1.4");
      expect(out.endpoint).toMatch(/\.cognitiveservices\.azure\.com\/$/);
      expect(out.model).toBe("gpt-4.1-nano");
      expect(out.fqdn).toBe("alchemy-test-aci.eastus.azurecontainer.io");
      expect(out.siteUrl).toMatch(/^https:\/\/happy-.+\.azurestaticapps\.net$/);
      expect(Redacted.value(out.token)).toBe("deploy-token");

      const find = (fragment: string) => [...arm.resources.entries()].find(([k]) => k.includes(fragment))?.[1];
      const vm = find("/virtualmachines/");
      expect(vm.properties.osProfile.linuxConfiguration.disablePasswordAuthentication).toBe(true);
      expect(vm.properties.storageProfile.osDisk.deleteOption).toBe("Delete");
      expect(vm.properties.userData).toBe(Buffer.from("hello").toString("base64"));

      // Identical forced redeploy: nothing to write, secure values and all.
      let mark = arm.writes.length;
      yield* stack.deploy(program(v1), { force: true });
      expect(arm.writes.slice(mark)).toEqual([]);

      // In-place updates: resize, user data, capacity, a secret, a setting.
      mark = arm.writes.length;
      const updated = yield* stack.deploy(
        program({ size: "Standard_B2als_v2", capacity: 2, greeting: "hi", secret: "s2", setting: "two" }),
      );
      expect(updated.vmId).toBe(out.vmId);
      expect(updated.vmSize).toBe("Standard_B2als_v2");
      const writes = arm.writes.slice(mark);
      expect(writes.filter((w) => w.startsWith("DELETE"))).toEqual([]);
      expect(writes.some((w) => /PATCH .*virtualMachines\//i.test(w))).toBe(true);
      expect(writes.some((w) => /PUT .*deployments\/chat$/i.test(w))).toBe(true);
      expect(writes.some((w) => /PUT .*containerGroups\//i.test(w))).toBe(true);
      expect(writes.some((w) => /PUT .*staticSites\/.*\/config\/appsettings$/i.test(w))).toBe(true);
      expect(find("/deployments/chat").sku.capacity).toBe(2);

      yield* stack.destroy();
      expect([...arm.resources.keys()].filter((k) => !k.endsWith("/config/appsettings"))).toEqual([]);
    }),
  { timeout: 120_000 },
);
