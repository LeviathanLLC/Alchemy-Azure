import { ConsumptionManagementClient } from "@azure/arm-consumption";
import { client } from "../Clients.ts";

export const consumptionClient = client(
  "consumption",
  (credential, subscriptionId, options) => new ConsumptionManagementClient(credential, subscriptionId, options),
);
