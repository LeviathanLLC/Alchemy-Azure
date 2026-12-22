import type { ApplicationSecurityGroup as SdkAsg } from "@azure/arm-network";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import {
  azure,
  desiredTags,
  ensureRegistered,
  hasCode,
  ignoreNotFound,
  isOwned,
  orUndefinedIfNotFound,
  physicalName,
  resolveLocation,
  retryWhile,
  tagsDiffer,
  userTags,
} from "../Arm.ts";
import { armDiff } from "../internal/Diff.ts";
import { listOwned } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { networkClient } from "./Client.ts";

export interface ApplicationSecurityGroupProps {
  /** Resource group to create the group in. Changing it replaces the group. */
  resourceGroup: string;
  /** Name of the group. Generated when omitted. Changing it replaces the group. */
  name?: string;
  /**
   * Location of the group: the same as its members. Changing it replaces the group.
   * @default the resource group's location
   */
  location?: string;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface ApplicationSecurityGroupAttributes {
  /** Name of the group. */
  name: string;
  /** ARM ID of the group: use it in NSG rules and a VM's `applicationSecurityGroupIds`. */
  applicationSecurityGroupId: string;
  /** Resource group of the group. */
  resourceGroup: string;
  /** Location of the group. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface ApplicationSecurityGroup extends Resource<
  "Azure.Network.ApplicationSecurityGroup",
  ApplicationSecurityGroupProps,
  ApplicationSecurityGroupAttributes,
  never,
  Providers
> {}

/**
 * An application security group (`Microsoft.Network/applicationSecurityGroups`):
 * a named set of network interfaces that NSG rules can target instead of IP ranges.
 *
 * ### Rules by Role, Not by IP
 * **Example:** Only web servers may reach the database servers
 * ```typescript
 * const web = yield* Azure.Network.ApplicationSecurityGroup("web", { resourceGroup });
 * const db = yield* Azure.Network.ApplicationSecurityGroup("db", { resourceGroup });
 * yield* Azure.Network.NetworkSecurityGroup("data", {
 *   resourceGroup,
 *   securityRules: [{
 *     name: "web-to-db", priority: 100, direction: "Inbound", access: "Allow", protocol: "Tcp",
 *     sourceApplicationSecurityGroupIds: [web.applicationSecurityGroupId],
 *     destinationApplicationSecurityGroupIds: [db.applicationSecurityGroupId],
 *     destinationPortRanges: ["5432"],
 *   }],
 * });
 * ```
 *
 * @resource
 */
export const ApplicationSecurityGroup = Resource<ApplicationSecurityGroup>("Azure.Network.ApplicationSecurityGroup");

const asgName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 80 });

const getAsg = (resourceGroup: string, name: string) =>
  Effect.flatMap(networkClient, (client) =>
    orUndefinedIfNotFound(
      azure("applicationSecurityGroups.get", () => client.applicationSecurityGroups.get(resourceGroup, name)),
    ),
  );

const toAttrs = (resourceGroup: string, name: string, g: SdkAsg): ApplicationSecurityGroupAttributes => ({
  name,
  applicationSecurityGroupId: g.id!,
  resourceGroup,
  location: g.location ?? "",
  tags: userTags(g.tags),
});

export const ApplicationSecurityGroupProvider = () =>
  Provider.succeed(ApplicationSecurityGroup, {
    stables: ["name", "applicationSecurityGroupId", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds);
    }),

    list: () =>
      listOwned("Microsoft.Network/applicationSecurityGroups", (r) =>
        getAsg(r.resourceGroup, r.name).pipe(Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o))),
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* asgName(id, olds.name));
      const observed = yield* getAsg(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.Network");
      const client = yield* networkClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* asgName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);

      let observed = yield* getAsg(resourceGroup, name);
      if (observed === undefined) {
        const location = yield* resolveLocation(resourceGroup, news.location, output?.location);
        observed = yield* azure("applicationSecurityGroups.createOrUpdate", () =>
          client.applicationSecurityGroups.createOrUpdate(resourceGroup, name, { location, tags }),
        );
      } else if (tagsDiffer(observed.tags, tags)) {
        observed = yield* azure("applicationSecurityGroups.updateTags", () =>
          client.applicationSecurityGroups.updateTags(resourceGroup, name, { tags }),
        );
      }
      return toAttrs(resourceGroup, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* networkClient;
      // Members (NICs, NSG rules) are released some time after they're deleted.
      yield* ignoreNotFound(
        azure("applicationSecurityGroups.delete", () =>
          client.applicationSecurityGroups.delete(output.resourceGroup, output.name),
        ),
      ).pipe(retryWhile(hasCode("InUseApplicationSecurityGroupCannotBeDeleted", "ApplicationSecurityGroupInUse", "RetryableError"), { times: 18, spacing: "10 seconds" }));
    }),
  });
