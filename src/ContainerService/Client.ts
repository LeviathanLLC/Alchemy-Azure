import { ContainerServiceClient } from "@azure/arm-containerservice";
import { client } from "../Clients.ts";

export const containerServiceClient = client(
  "containerservice",
  (credential, subscriptionId, options) => new ContainerServiceClient(credential, subscriptionId, options),
);
