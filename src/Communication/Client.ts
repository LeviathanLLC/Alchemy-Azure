import { CommunicationServiceManagementClient } from "@azure/arm-communication";
import { client } from "../Clients.ts";

export const communicationClient = client(
  "communication",
  (credential, subscriptionId, options) => new CommunicationServiceManagementClient(credential, subscriptionId, options),
);
