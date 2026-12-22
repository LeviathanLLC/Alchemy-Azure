import { DataProtectionClient } from "@azure/arm-dataprotection";
import { client } from "../Clients.ts";

export const dataProtectionClient = client(
  "dataprotection",
  (credential, subscriptionId, options) => new DataProtectionClient(credential, subscriptionId, options),
);
