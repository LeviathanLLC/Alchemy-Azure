import { ContainerRegistryManagementClient } from "@azure/arm-containerregistry";
import { client } from "../Clients.ts";

export const containerRegistryClient = client(
  "containerregistry",
  (credential, subscriptionId, options) => new ContainerRegistryManagementClient(credential, subscriptionId, options),
);
