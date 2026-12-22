import { EventHubManagementClient } from "@azure/arm-eventhub";
import { client } from "../Clients.ts";

/** The `@azure/arm-eventhub` management client for the current environment. */
export const eventHubClient = client(
  "eventhub",
  (credential, subscriptionId, options) => new EventHubManagementClient(credential, subscriptionId, options),
);
