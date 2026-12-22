import { ExtensionsClient } from "@azure/arm-kubernetesconfiguration-extensions";
import { FluxConfigurationClient } from "@azure/arm-kubernetesconfiguration-fluxconfigurations";
import * as Effect from "effect/Effect";
import { azure, AzureError, hasCode, retryWhile } from "../Arm.ts";
import { client } from "../Clients.ts";

export const extensionsClient = client(
  "k8s-extensions",
  (credential, subscriptionId, options) => new ExtensionsClient(credential, subscriptionId, options),
);

export const fluxClient = client(
  "k8s-flux",
  (credential, subscriptionId, options) => new FluxConfigurationClient(credential, subscriptionId, options),
);

/** The cluster an extension or Flux configuration lives on, from its ARM ID. */
export interface ClusterRef {
  readonly resourceGroup: string;
  /** Resource provider: `Microsoft.ContainerService` (AKS) or `Microsoft.Kubernetes` (Arc). */
  readonly rp: string;
  /** Resource type: `managedClusters` or `connectedClusters`. */
  readonly type: string;
  readonly name: string;
}

export const clusterRef = (clusterId: string): ClusterRef => {
  const segments = clusterId.split("/").filter(Boolean);
  const lower = segments.map((s) => s.toLowerCase());
  const group = lower.indexOf("resourcegroups");
  const providers = lower.indexOf("providers");
  return {
    resourceGroup: segments[group + 1] ?? "",
    rp: segments[providers + 1] ?? "Microsoft.ContainerService",
    type: segments[providers + 2] ?? "managedClusters",
    name: segments[providers + 3] ?? "",
  };
};

/**
 * A cluster runs one operation at a time, and extension installs queue
 * behind cluster and node pool updates: retry while another is in progress.
 */
export const retryBusy = retryWhile(
  hasCode("OperationNotAllowed", "AnotherOperationInProgress", "EtagMismatch", "ExtensionOperationInProgress"),
  { times: 30, spacing: "10 seconds" },
);

type ErrorBody = { error?: { details?: { code?: string; message?: string }[] } } | undefined;

/**
 * `azure(...)` for these modular SDKs, keeping the details of a failure:
 * they drop the error body's `details[]`, where Azure puts the reason for a
 * bare `InvalidInputParameters` ("Please fix the errors detailed below").
 */
export const azureDetailed = <A>(
  operation: string,
  call: (options: { onResponse: (response: { status: number; parsedBody?: unknown; bodyAsText?: string | null }) => void }) => PromiseLike<A>,
) => {
  let body: ErrorBody;
  return azure(operation, () =>
    call({
      onResponse: (response) => {
        if (response.status < 400) return;
        try {
          body = (response.parsedBody ?? JSON.parse(response.bodyAsText ?? "null")) as ErrorBody;
        } catch {
          body = undefined;
        }
      },
    }),
  ).pipe(
    Effect.mapError((error) => {
      const details = body?.error?.details ?? [];
      if (details.length === 0 || error.message.includes("[")) return error;
      const more = details.map((d) => [d.code, d.message].filter(Boolean).join(": ")).join("; ");
      return new AzureError({ ...error, message: `${error.message} [${more}]` });
    }),
  );
};
