/**
 * The Azure Blob state store against Azurite (Microsoft's local Storage
 * emulator): Alchemy's bucket store does the layout and leasing, this checks
 * the blob adapter underneath it (listing, ETag-conditional writes, deletes).
 */
import { State, type StateService } from "alchemy/State/State";
import { afterAll, beforeAll, expect, test } from "bun:test";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { blobState } from "../../src/BlobState.ts";

// Azurite's well-known development account.
const ACCOUNT = "devstoreaccount1";
const KEY = "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==";

let azurite: ReturnType<typeof Bun.spawn>;
let url = "";

beforeAll(async () => {
  const port = 20000 + Math.floor(Math.random() * 20000);
  azurite = Bun.spawn(
    [new URL("../../node_modules/.bin/azurite-blob", import.meta.url).pathname, "--silent", "--skipApiVersionCheck", "--inMemoryPersistence", "--blobPort", String(port)],
    { stdout: "ignore", stderr: "ignore" },
  );
  url = `http://127.0.0.1:${port}/${ACCOUNT}`;
  for (let i = 0; i < 100; i++) {
    const ok = await fetch(`${url}?comp=list`).then(() => true, () => false);
    if (ok) return;
    await Bun.sleep(100);
  }
  throw new Error("Azurite did not start");
}, 30_000);

afterAll(() => {
  azurite?.kill();
});

/** Run `f` against a fresh store over the same container. */
const withStore = <A, E>(f: (state: StateService) => Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const context = yield* Layer.build(
          blobState({ account: url, accountKey: KEY, container: "state", prefix: "team" }),
        );
        const state = yield* Context.get(context, State);
        return yield* f(state);
      }),
    ).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
  );

const row = (id: string) => ({
  status: "created",
  logicalId: id,
  fqn: id,
  instanceId: "abc",
  resourceType: "Test.Thing",
  props: { n: 1 },
  attr: { id },
  providerVersion: 0,
  bindings: [],
  downstream: [],
});

test("stores, lists and deletes state rows", async () => {
  await withStore((state) =>
    Effect.gen(function* () {
      yield* state.set({ stack: "app", stage: "dev", fqn: "rg", value: row("rg") as any });
      yield* state.set({ stack: "app", stage: "dev", fqn: "ns/db", value: row("ns/db") as any });
      yield* state.set({ stack: "app", stage: "prod", fqn: "rg", value: row("rg") as any });
      yield* state.setOutput({ stack: "app", stage: "dev", value: { url: "https://x" } });
    }),
  );

  // A second store (another process, say) sees it all.
  const seen = await withStore((state) =>
    Effect.gen(function* () {
      return {
        stacks: yield* state.listStacks(),
        stages: [...(yield* state.listStages("app"))].sort(),
        fqns: [...(yield* state.list({ stack: "app", stage: "dev" }))].sort(),
        rg: yield* state.get({ stack: "app", stage: "dev", fqn: "rg" }),
        output: yield* state.getOutput({ stack: "app", stage: "dev" }),
      };
    }),
  );
  expect(seen.stacks).toEqual(["app"]);
  expect(seen.stages).toEqual(["dev", "prod"]);
  expect(seen.fqns).toEqual(["ns/db", "rg"]);
  expect(seen.rg).toMatchObject({ logicalId: "rg", attr: { id: "rg" } });
  expect(seen.output).toEqual({ url: "https://x" });

  const after = await withStore((state) =>
    Effect.gen(function* () {
      yield* state.delete({ stack: "app", stage: "dev", fqn: "ns/db" });
      yield* state.deleteStack({ stack: "app", stage: "prod" });
      return {
        fqns: yield* state.list({ stack: "app", stage: "dev" }),
        gone: yield* state.get({ stack: "app", stage: "prod", fqn: "rg" }),
      };
    }),
  );
  expect(after.fqns).toEqual(["rg"]);
  expect(after.gone).toBeUndefined();
}, 60_000);

test("a second writer to the same stage is refused while the first holds the lease", async () => {
  const outcome = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const make = () =>
          Layer.build(blobState({ account: url, accountKey: KEY, container: "state", prefix: "lease" })).pipe(
            Effect.map((context) => Context.get(context, State)),
            Effect.flatten,
          );
        const first = yield* make();
        const second = yield* make();
        yield* first.set({ stack: "app", stage: "dev", fqn: "a", value: row("a") as any });
        return yield* second
          .set({ stack: "app", stage: "dev", fqn: "b", value: row("b") as any })
          .pipe(Effect.match({ onFailure: (e) => e.message, onSuccess: () => "written" }));
      }),
    ).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
  );
  expect(outcome).not.toBe("written");
}, 60_000);
