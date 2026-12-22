import type { Identity } from "@azure/arm-msi";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import {
  azure,
  desiredTags,
  ensureRegistered,
  ignoreNotFound,
  isOwned,
  orUndefinedIfNotFound,
  physicalName,
  resolveLocation,
  tagsDiffer,
  userTags,
} from "../Arm.ts";
import { msiClient } from "../Clients.ts";
import { armDiff } from "../internal/Diff.ts";
import type { Providers } from "../Providers.ts";
import { listOwned } from "../internal/List.ts";

export interface UserAssignedIdentityProps {
  /** Resource group to create the identity in. Changing it replaces the identity. */
  resourceGroup: string;
  /**
   * Name of the identity (3-128 letters, digits, `-` and `_`). Generated when
   * omitted. Changing it replaces the identity.
   */
  name?: string;
  /**
   * Location of the identity. Changing it replaces the identity.
   * @default the resource group's location
   */
  location?: string;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface UserAssignedIdentityAttributes {
  /** Name of the identity. */
  name: string;
  /** Resource group of the identity. */
  resourceGroup: string;
  /** Location of the identity. */
  location: string;
  /** ARM ID of the identity: assign it to apps with `identity.userAssignedIdentities`. */
  identityId: string;
  /** Object ID of the identity's service principal: use it in role assignments. */
  principalId: string;
  /** Application (client) ID: set it as `AZURE_CLIENT_ID` for `DefaultAzureCredential` in apps. */
  clientId: string;
  /** Tenant of the identity. */
  tenantId: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface UserAssignedIdentity extends Resource<
  "Azure.ManagedIdentity.UserAssignedIdentity",
  UserAssignedIdentityProps,
  UserAssignedIdentityAttributes,
  never,
  Providers
> {}

/**
 * A user-assigned managed identity (`Microsoft.ManagedIdentity/userAssignedIdentities`):
 * an Entra identity Azure manages for you, attachable to Container Apps,
 * Web Apps, Functions and VMs, and grantable access with role assignments.
 *
 * ### Creating an Identity
 * **Example:** Identity that can read blobs
 * ```typescript
 * const identity = yield* Azure.ManagedIdentity.UserAssignedIdentity("app", {
 *   resourceGroup: group.resourceGroupName,
 * });
 * yield* Azure.Authorization.RoleAssignment("app-reads-blobs", {
 *   scope: account.storageAccountId,
 *   roleDefinitionId: Azure.Authorization.BuiltInRole.StorageBlobDataReader,
 *   principalId: identity.principalId,
 *   principalType: "ServicePrincipal",
 * });
 * ```
 *
 * @resource
 */
export const UserAssignedIdentity = Resource<UserAssignedIdentity>(
  "Azure.ManagedIdentity.UserAssignedIdentity",
);

const identityName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 128 });

const getIdentity = (resourceGroup: string, name: string) =>
  Effect.flatMap(msiClient, (client) =>
    orUndefinedIfNotFound(
      azure("userAssignedIdentities.get", () => client.userAssignedIdentities.get(resourceGroup, name)),
    ),
  );

const toAttrs = (resourceGroup: string, name: string, identity: Identity): UserAssignedIdentityAttributes => ({
  name,
  resourceGroup,
  location: identity.location,
  identityId: identity.id!,
  principalId: identity.principalId!,
  clientId: identity.clientId!,
  tenantId: identity.tenantId!,
  tags: userTags(identity.tags),
});

export const UserAssignedIdentityProvider = () =>
  Provider.succeed(UserAssignedIdentity, {
    stables: ["name", "resourceGroup", "location", "identityId", "principalId", "clientId", "tenantId"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds);
    }),

    list: () =>
      listOwned(
        "Microsoft.ManagedIdentity/userAssignedIdentities",
        (r) =>
          getIdentity(r.resourceGroup, r.name).pipe(
            Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o)),
          )
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* identityName(id, olds.name));
      const observed = yield* getIdentity(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.ManagedIdentity");
      const client = yield* msiClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* identityName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);

      let observed = yield* getIdentity(resourceGroup, name);
      if (observed === undefined) {
        const location = yield* resolveLocation(resourceGroup, news.location, output?.location);
        observed = yield* azure("userAssignedIdentities.createOrUpdate", () =>
          client.userAssignedIdentities.createOrUpdate(resourceGroup, name, { location, tags }),
        );
      } else if (tagsDiffer(observed.tags, tags)) {
        observed = yield* azure("userAssignedIdentities.update", () =>
          client.userAssignedIdentities.update(resourceGroup, name, { tags }),
        );
      }
      return toAttrs(resourceGroup, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* msiClient;
      yield* ignoreNotFound(
        azure("userAssignedIdentities.delete", () =>
          client.userAssignedIdentities.delete(output.resourceGroup, output.name),
        ),
      );
    }),
  });
