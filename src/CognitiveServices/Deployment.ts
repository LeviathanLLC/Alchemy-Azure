import type { Deployment as SdkDeployment } from "@azure/arm-cognitiveservices";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { azure, hasCode, ignoreNotFound, orUndefinedIfNotFound, physicalName, retryWhile, sameName } from "../Arm.ts";
import { listNone } from "../internal/List.ts";
import type { Providers } from "../Providers.ts";
import { cognitiveClient } from "./Client.ts";

export interface DeploymentProps {
  /** Resource group of the account. Changing it replaces the deployment. */
  resourceGroup: string;
  /** Name of the account (`Azure.CognitiveServices.Account`). Changing it replaces the deployment. */
  account: string;
  /**
   * Deployment name: what callers pass as the model/deployment in API
   * calls, so usually worth pinning (e.g. `"chat"`). Generated when omitted.
   * Changing it replaces the deployment.
   */
  name?: string;
  /** The model to serve. Changing `name` or `format` replaces the deployment. */
  model: {
    /** Model name, e.g. `gpt-5-mini`, `text-embedding-3-small`. */
    name: string;
    /** Model version, e.g. `2025-08-07`. @default the model's current default version */
    version?: string;
    /** @default "OpenAI" */
    format?: string;
  };
  /**
   * Deployment type and capacity. `capacity` is in units of 1,000 tokens per
   * minute for Standard types. Changing `name` replaces the deployment.
   * @default { name: "GlobalStandard", capacity: 1 }
   */
  sku?: { name?: string; capacity?: number };
  /** When to move to a newer model version. @default "OnceNewDefaultVersionAvailable" */
  versionUpgradeOption?: "OnceNewDefaultVersionAvailable" | "OnceCurrentVersionExpired" | "NoAutoUpgrade";
  /** Content filter (RAI policy) name. @default the service default */
  raiPolicyName?: string;
}

export interface DeploymentAttributes {
  /** Deployment name: pass it as the model/deployment in API calls. */
  name: string;
  /** ARM ID of the deployment. */
  deploymentId: string;
  /** Resource group of the account. */
  resourceGroup: string;
  /** Name of the account. */
  account: string;
  /** Model name. */
  modelName: string;
  /** Model version Azure resolved. */
  modelVersion: string;
}

export interface Deployment extends Resource<
  "Azure.CognitiveServices.Deployment",
  DeploymentProps,
  DeploymentAttributes,
  never,
  Providers
> {}

/**
 * A model deployment in an AI services account
 * (`Microsoft.CognitiveServices/accounts/deployments`). Standard deployment
 * types bill per token, with nothing charged while idle.
 *
 * ### Deploying a Model
 * **Example:** A chat model on global standard capacity
 * ```typescript
 * const chat = yield* Azure.CognitiveServices.Deployment("chat", {
 *   resourceGroup,
 *   account: ai.name,
 *   name: "chat",
 *   model: { name: "gpt-5-mini", version: "2025-08-07" },
 *   sku: { name: "GlobalStandard", capacity: 10 },
 * });
 * ```
 *
 * @resource
 */
export const Deployment = Resource<Deployment>("Azure.CognitiveServices.Deployment");

const deploymentName = (id: string, name: string | undefined) => physicalName(id, name, { maxLength: 64 });

const getDeployment = (resourceGroup: string, account: string, name: string) =>
  Effect.flatMap(cognitiveClient, (client) =>
    orUndefinedIfNotFound(
      azure("deployments.get", () => client.deployments.get(resourceGroup, account, name)),
    ),
  );

/** An account runs one deployment operation at a time: retry while another is in progress. */
const retryBusy = retryWhile(hasCode("RequestConflict", "AnotherOperationInProgress", "Conflict"), {
  times: 30,
  spacing: "10 seconds",
});

const toAttrs = (resourceGroup: string, account: string, name: string, d: SdkDeployment): DeploymentAttributes => ({
  name,
  deploymentId: d.id!,
  resourceGroup,
  account,
  modelName: d.properties?.model?.name ?? "",
  modelVersion: d.properties?.model?.version ?? "",
});

export const DeploymentProvider = () =>
  Provider.succeed(Deployment, {
    stables: ["name", "deploymentId", "resourceGroup", "account"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      if (output === undefined) return undefined;
      const n = news as Record<string, any>;
      const pinned = typeof n.name === "string";
      const replace = { action: "replace", deleteFirst: pinned } as const;
      for (const [key, current] of [
        ["name", output.name],
        ["resourceGroup", output.resourceGroup],
        ["account", output.account],
      ] as const) {
        if (n[key] === undefined) continue;
        if (typeof n[key] !== "string" || !sameName(n[key], current)) return replace;
      }
      if (olds === undefined || !isResolved(n.model) || !isResolved(n.sku)) return undefined;
      if (n.model?.name !== olds.model.name) return replace;
      if ((n.model?.format ?? "OpenAI") !== (olds.model.format ?? "OpenAI")) return replace;
      if ((n.sku?.name ?? "GlobalStandard") !== (olds.sku?.name ?? "GlobalStandard")) return replace;
      return undefined;
    }),

    // Untagged child resource: deleted with its account, nothing for nuke to list.
    list: listNone,

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const account = output?.account ?? olds.account;
      const name = output?.name ?? (yield* deploymentName(id, olds.name));
      const observed = yield* getDeployment(resourceGroup, account, name);
      return observed === undefined ? undefined : toAttrs(resourceGroup, account, name, observed);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      const client = yield* cognitiveClient;
      const { resourceGroup, account } = news;
      const name = news.name ?? output?.name ?? (yield* deploymentName(id, undefined));
      const sku = { name: news.sku?.name ?? "GlobalStandard", capacity: news.sku?.capacity ?? 1 };
      const versionUpgradeOption = news.versionUpgradeOption ?? "OnceNewDefaultVersionAvailable";

      const observed = yield* getDeployment(resourceGroup, account, name);
      const p = observed?.properties;
      const inSync =
        observed !== undefined &&
        p?.model?.name === news.model.name &&
        (news.model.version === undefined || p?.model?.version === news.model.version) &&
        observed.sku?.name === sku.name &&
        (observed.sku?.capacity ?? 0) === sku.capacity &&
        (p?.versionUpgradeOption ?? "OnceNewDefaultVersionAvailable") === versionUpgradeOption &&
        (news.raiPolicyName === undefined || p?.raiPolicyName === news.raiPolicyName);
      if (inSync) return toAttrs(resourceGroup, account, name, observed);

      // PUT is an upsert; a version or capacity change updates in place.
      const deployment = yield* azure("deployments.createOrUpdate", () =>
        client.deployments.createOrUpdate(resourceGroup, account, name, {
          sku,
          properties: {
            model: {
              format: news.model.format ?? "OpenAI",
              name: news.model.name,
              version: news.model.version ?? (p?.model?.name === news.model.name ? p?.model?.version : undefined),
            },
            versionUpgradeOption,
            raiPolicyName: news.raiPolicyName ?? p?.raiPolicyName,
          },
        }),
      ).pipe(retryBusy);
      return toAttrs(resourceGroup, account, name, deployment);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* cognitiveClient;
      yield* ignoreNotFound(
        azure("deployments.delete", () => client.deployments.delete(output.resourceGroup, output.account, output.name)),
      ).pipe(retryBusy);
    }),
  });
