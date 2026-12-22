import * as Effect from "effect/Effect";
import { azure, type AzureError } from "../Arm.ts";
import { resourcesClient } from "../Clients.ts";

/**
 * `list()` support for `alchemy unsafe nuke`.
 *
 * Nuke deletes whatever a provider's `list()` returns, with no stack state to
 * go by. On a shared subscription that must never include resources Alchemy
 * did not create, so every list here returns only resources that carry
 * Alchemy's `alchemy::stack` ownership tag (`alchemy__stack` on DNS
 * resources, which can't store `:` in tag keys), from any stack or stage.
 * Resources managed by another resource (`managedBy`, e.g. an AKS node
 * resource group) are left to their manager.
 */

/** Where a listed resource lives, parsed from its ARM ID. */
export interface ArmRef {
  readonly id: string;
  readonly resourceGroup: string;
  /** The resource's own name (last ID segment). */
  readonly name: string;
  /**
   * Names of the parent resources, outermost first, e.g. `[server]` for
   * `.../servers/{server}/databases/{name}`.
   */
  readonly parents: ReadonlyArray<string>;
}

/** A resource as the generic `resources.list` API reports it. */
export interface ListedResource {
  readonly id?: string;
  readonly kind?: string;
  readonly managedBy?: string;
  readonly sku?: { readonly name?: string; readonly tier?: string };
  readonly tags?: Record<string, string | undefined>;
}

const STACK_TAGS = ["alchemy::stack", "alchemy__stack"];

/** Whether tags mark a resource as created by Alchemy (any stack, any stage). */
export const isAlchemyManaged = (tags: Record<string, string | undefined> | undefined) =>
  tags !== undefined && STACK_TAGS.some((key) => typeof tags[key] === "string");

export const parseArmId = (id: string): ArmRef => {
  const segments = id.split("/").filter(Boolean);
  const groupIndex = segments.findIndex((s) => s.toLowerCase() === "resourcegroups");
  const providerIndex = segments.findIndex((s) => s.toLowerCase() === "providers");
  // After `providers/{namespace}` the segments alternate type/name.
  const names = segments.slice(providerIndex + 2).filter((_, i) => i % 2 === 1);
  return {
    id,
    resourceGroup: segments[groupIndex + 1] ?? "",
    name: names.at(-1) ?? "",
    parents: names.slice(0, -1),
  };
};

/**
 * Every Alchemy-owned resource of an ARM type (`Microsoft.Network/virtualNetworks`,
 * `Microsoft.Sql/servers/databases`, ...) in the subscription, loaded through
 * the provider's own observe + attributes mapping so each item is the same
 * shape `read` returns. `where` narrows types that share an ARM type, such
 * as web apps and function apps (`Microsoft.Web/sites`).
 */
export const listOwned = <A, R>(
  resourceType: string,
  load: (ref: ArmRef) => Effect.Effect<A | undefined, AzureError, R>,
  where: (resource: ListedResource) => boolean = () => true,
) =>
  Effect.gen(function* () {
    const client = yield* resourcesClient;
    const listed = yield* azure("resources.list", async () => {
      const all: ListedResource[] = [];
      for await (const resource of client.resources.list({
        filter: `resourceType eq '${resourceType}'`,
      })) {
        all.push(resource);
      }
      return all;
    });
    const owned = listed.filter(
      (r) => r.id !== undefined && r.managedBy === undefined && isAlchemyManaged(r.tags) && where(r),
    );
    const loaded = yield* Effect.forEach(owned, (r) => load(parseArmId(r.id!)), {
      concurrency: 8,
    });
    return loaded.filter((a): a is Exclude<A, undefined> => a !== undefined);
  });

/**
 * For child resources that carry no tags of their own (subnets, queues,
 * blob containers, firewall rules, ...): they are deleted with their parent,
 * so nuke has nothing to list for them.
 */
export const listNone = () => Effect.succeed([] as never[]);
