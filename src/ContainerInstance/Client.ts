import { ContainerInstanceManagementClient } from "@azure/arm-containerinstance";
import { client } from "../Clients.ts";

export const containerInstanceClient = client(
  "containerinstance",
  (credential, subscriptionId, options) => new ContainerInstanceManagementClient(credential, subscriptionId, options),
);
