import { AppConfigurationManagementClient } from "@azure/arm-appconfiguration";
import { client } from "../Clients.ts";

export const appConfigurationClient = client(
  "appconfiguration",
  (credential, subscriptionId, options) => new AppConfigurationManagementClient(credential, subscriptionId, options),
);
