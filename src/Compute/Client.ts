import { ComputeManagementClient } from "@azure/arm-compute";
import { client } from "../Clients.ts";

export const computeClient = client(
  "compute",
  (credential, subscriptionId, options) => new ComputeManagementClient(credential, subscriptionId, options),
);
