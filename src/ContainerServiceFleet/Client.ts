import { ContainerServiceFleetClient } from "@azure/arm-containerservicefleet";
import { client } from "../Clients.ts";

export const fleetClient = client(
  "containerservicefleet",
  (credential, subscriptionId, options) => new ContainerServiceFleetClient(credential, subscriptionId, options),
);
