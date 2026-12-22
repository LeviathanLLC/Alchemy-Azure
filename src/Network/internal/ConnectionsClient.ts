import { NetworkManagementClient } from "@azure/arm-network";
import type { PipelinePolicy } from "@azure/core-rest-pipeline";
import { client } from "../../Clients.ts";

/**
 * Azure returns a connection's gateway references (`virtualNetworkGateway1`,
 * `virtualNetworkGateway2`, `localNetworkGateway2`) as bare `{ id }`
 * objects, and `@azure/arm-network` 39's deserializer reads their missing
 * `properties` and throws. This policy gives them an empty `properties` on
 * every connection response, polling included.
 */
const GATEWAY_REFS = ["virtualNetworkGateway1", "virtualNetworkGateway2", "localNetworkGateway2"];

const patch = (resource: any) => {
  const props = resource?.properties;
  if (props === undefined || props === null || typeof props !== "object") return;
  for (const key of GATEWAY_REFS) {
    if (props[key] && typeof props[key] === "object") props[key].properties ??= {};
  }
};

export const connectionRefsPolicy: PipelinePolicy = {
  name: "alchemyConnectionGatewayRefs",
  sendRequest: async (request, next) => {
    const response = await next(request);
    if (!/\/providers\/microsoft\.network\/connections\//i.test(new URL(request.url).pathname)) return response;
    if (!response.bodyAsText) return response;
    try {
      const body = JSON.parse(response.bodyAsText);
      patch(body);
      for (const item of Array.isArray(body?.value) ? body.value : []) patch(item);
      response.bodyAsText = JSON.stringify(body);
    } catch {
      // Not JSON: leave it.
    }
    return response;
  },
};

/** A network client for connections, with {@link connectionRefsPolicy}. */
export const connectionsClient = client("network-connections", (credential, subscriptionId, options) =>
  new NetworkManagementClient(credential, subscriptionId, {
    ...options,
    additionalPolicies: [...(options.additionalPolicies ?? []), { policy: connectionRefsPolicy, position: "perCall" }],
  }),
);
