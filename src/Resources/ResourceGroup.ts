import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import {
  azure,
  desiredTags,
  ignoreNotFound,
  isOwned,
  orUndefinedIfNotFound,
  physicalName,
  tagsDiffer,
  userTags,
} from "../Arm.ts";
import { resourcesClient } from "../Clients.ts";
import { azureEnvironment } from "../Environment.ts";
import { armDiff } from "../internal/Diff.ts";
import { isAlchemyManaged } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";

export interface ResourceGroupProps {
  /**
   * Name of the resource group: 1-90 letters, digits, `-`, `_`, `.` and
   * `()`, not ending in `.`. Generated from the stack, stage and logical ID
   * when omitted. Changing it replaces the group.
   */
  name?: string;
  /**
   * Location that stores the group's metadata, e.g. `westeurope`. Resources
   * in the group default to it. Changing it replaces the group.
   * @default the `Azure.location` layer, else the profile location, else `eastus`
   */
  location?: string;
  /** User tags. Alchemy's ownership tags are added automatically. */
  tags?: Record<string, string>;
}

export interface ResourceGroupAttributes {
  /** Name of the resource group. */
  name: string;
  /** Name of the resource group (alias of `name`, for symmetry with other resources' `resourceGroup`). */
  resourceGroupName: string;
  /** ARM ID, `/subscriptions/{id}/resourceGroups/{name}`. */
  resourceGroupId: string;
  /** Location of the group. */
  location: string;
  /** User tags (Alchemy ownership tags stripped). */
  tags: Record<string, string>;
}

export interface ResourceGroup extends Resource<
  "Azure.Resources.ResourceGroup",
  ResourceGroupProps,
  ResourceGroupAttributes,
  never,
  Providers
> {}

/**
 * An Azure resource group: the container every other Azure resource lives in.
 * Deleting a resource group deletes everything in it.
 *
 * ### Creating a Resource Group
 * **Example:** Resource group with a generated name
 * ```typescript
 * const group = yield* Azure.Resources.ResourceGroup("app", { location: "westeurope" });
 * const account = yield* Azure.Storage.StorageAccount("files", {
 *   resourceGroup: group.resourceGroupName,
 * });
 * ```
 *
 * @resource
 */
export const ResourceGroup = Resource<ResourceGroup>("Azure.Resources.ResourceGroup");

const groupName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 80 });

const getGroup = (name: string) =>
  Effect.flatMap(resourcesClient, (client) =>
    orUndefinedIfNotFound(azure("resourceGroups.get", () => client.resourceGroups.get(name))),
  );

const toAttrs = (
  subscriptionId: string,
  name: string,
  group: { id?: string; location: string; tags?: Record<string, string> },
): ResourceGroupAttributes => ({
  name,
  resourceGroupName: name,
  resourceGroupId: group.id ?? `/subscriptions/${subscriptionId}/resourceGroups/${name}`,
  location: group.location,
  tags: userTags(group.tags),
});

export const ResourceGroupProvider = () =>
  Provider.succeed(ResourceGroup, {
    stables: ["name", "resourceGroupName", "resourceGroupId", "location"],

    diff: Effect.fn(function* ({ news = {}, olds, output }) {
      return armDiff(news, output, olds);
    }),

    // `alchemy unsafe nuke`: delete groups before anything else, so the
    // resources inside go with their group instead of one by one.
    nuke: { dependsOn: ["Azure.*"] },

    // Alchemy-owned groups only; never a group another resource manages
    // (an AKS node resource group goes with its cluster).
    list: () =>
      Effect.gen(function* () {
        const { subscriptionId } = yield* azureEnvironment;
        const client = yield* resourcesClient;
        const groups = yield* azure("resourceGroups.list", async () => {
          const all = [];
          for await (const group of client.resourceGroups.list()) all.push(group);
          return all;
        });
        return groups
          .filter((g) => g.name && !g.managedBy && isAlchemyManaged(g.tags))
          .map((g) => toAttrs(subscriptionId, g.name!, g));
      }),

    read: Effect.fn(function* ({ id, olds, output }) {
      const { subscriptionId } = yield* azureEnvironment;
      const name = output?.name ?? (yield* groupName(id, olds?.name));
      const observed = yield* getGroup(name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(subscriptionId, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news = {}, output }) {
      const env = yield* azureEnvironment;
      const client = yield* resourcesClient;
      const name = news.name ?? output?.name ?? (yield* groupName(id, undefined));
      // A recorded location wins over the default, so changing the profile's
      // default location never moves existing groups.
      const location = news.location ?? output?.location ?? env.location;
      const tags = yield* desiredTags(id, news.tags);

      // Observe.
      const observed = yield* getGroup(name);
      // Ensure + sync. The PUT is an idempotent upsert; skip it when nothing changed.
      const group =
        observed === undefined
          ? yield* azure("resourceGroups.createOrUpdate", () =>
              client.resourceGroups.createOrUpdate(name, { location, tags }),
            )
          : tagsDiffer(observed.tags, tags)
            ? yield* azure("resourceGroups.update", () =>
                client.resourceGroups.update(name, { tags }),
              )
            : observed;
      return toAttrs(env.subscriptionId, name, group);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* resourcesClient;
      // Awaiting the poller waits until ARM has deleted the group and its contents.
      yield* ignoreNotFound(
        azure("resourceGroups.delete", () => client.resourceGroups.delete(output.name)),
      );
    }),
  });
