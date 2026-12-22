import { EventGridManagementClient } from "@azure/arm-eventgrid";
import { client } from "../Clients.ts";

export const eventGridClient = client(
  "eventgrid",
  (credential, subscriptionId, options) => new EventGridManagementClient(credential, subscriptionId, options),
);
