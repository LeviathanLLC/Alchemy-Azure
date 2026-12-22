import { ManagementLockClient } from "@azure/arm-locks";
import { PolicyClient } from "@azure/arm-policy";
import { client } from "../Clients.ts";

export const locksClient = client(
  "locks",
  (credential, subscriptionId, options) => new ManagementLockClient(credential, subscriptionId, options),
);

export const policyClient = client(
  "policy",
  (credential, subscriptionId, options) => new PolicyClient(credential, subscriptionId, options),
);

/** Modular SDKs put their own `/` before an ARM ID path parameter. */
export const scopePath = (armId: string) => armId.replace(/^\/+/, "");
