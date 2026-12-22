import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import picomatch from "picomatch";
import { contentHash } from "../../src/ContainerRegistry/Image.ts";
import { isAlchemyManaged, parseArmId } from "../../src/internal/List.ts";

describe("nuke listing", () => {
  test("parses resource group, name and parents from an ARM ID", () => {
    expect(
      parseArmId("/subscriptions/s/resourceGroups/rg-1/providers/Microsoft.Sql/servers/srv/databases/db"),
    ).toEqual({
      id: "/subscriptions/s/resourceGroups/rg-1/providers/Microsoft.Sql/servers/srv/databases/db",
      resourceGroup: "rg-1",
      name: "db",
      parents: ["srv"],
    });
    expect(parseArmId("/subscriptions/s/resourcegroups/rg/providers/Microsoft.Storage/storageAccounts/acct")).toMatchObject(
      { resourceGroup: "rg", name: "acct", parents: [] },
    );
  });

  test("only Alchemy's ownership tag (either spelling) marks a resource as listable", () => {
    expect(isAlchemyManaged({ "alchemy::stack": "app" })).toBe(true);
    expect(isAlchemyManaged({ alchemy__stack: "app" })).toBe(true);
    expect(isAlchemyManaged({ team: "data", alchemy: "yes" })).toBe(false);
    expect(isAlchemyManaged(undefined)).toBe(false);
  });

  test("a resource group's dependsOn glob matches every other Azure type", () => {
    const matches = picomatch(["Azure.*"]);
    expect(matches("Azure.Network.Subnet")).toBe(true);
    expect(matches("Azure.ContainerService.ManagedCluster")).toBe(true);
    expect(matches("Cloudflare.Worker")).toBe(false);
  });
});

describe("ContainerRegistry.Image content hash", () => {
  const dir = mkdtempSync(join(tmpdir(), "image-hash-"));
  const hash = (props: Record<string, unknown> = {}) =>
    Effect.runPromise(contentHash({ loginServer: "r.azurecr.io", repository: "api", context: dir, ...props }));

  test("changes with sources, build args and platform, not with ignored files", async () => {
    writeFileSync(join(dir, "Dockerfile"), "FROM scratch\nCOPY app.txt /\n");
    writeFileSync(join(dir, "app.txt"), "v1");
    writeFileSync(join(dir, ".dockerignore"), "node_modules\n*.log\n!keep.log\n");
    mkdirSync(join(dir, "node_modules"));
    const base = await hash();

    writeFileSync(join(dir, "debug.log"), "noise");
    writeFileSync(join(dir, "node_modules", "big.js"), "noise");
    expect(await hash()).toBe(base);

    writeFileSync(join(dir, "keep.log"), "re-included");
    const withKeep = await hash();
    expect(withKeep).not.toBe(base);

    writeFileSync(join(dir, "app.txt"), "v2");
    expect(await hash()).not.toBe(withKeep);
    const v2 = await hash();
    expect(await hash({ buildArgs: { A: "1" } })).not.toBe(v2);
    expect(await hash({ platform: "linux/arm64" })).not.toBe(v2);
    rmSync(dir, { recursive: true, force: true });
  });
});
