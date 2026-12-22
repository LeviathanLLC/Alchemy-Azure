import { ApiManagementClient } from "@azure/arm-apimanagement";
import { client } from "../Clients.ts";
import { hasCode, retryWhile } from "../Arm.ts";

export const apiManagementClient = client(
  "apimanagement",
  (credential, subscriptionId, options) => new ApiManagementClient(credential, subscriptionId, options),
);

/**
 * API Management serializes writes per service: a child written while the
 * service (or a sibling) is still updating answers 409/412 for a while.
 */
export const retryBusy = retryWhile(
  (error) =>
    error.statusCode === 409 ||
    error.statusCode === 412 ||
    hasCode("Conflict", "AnotherOperationInProgress", "PreconditionFailed", "ServiceActivationInProgress", "RetryableError")(error),
  { times: 20, spacing: "10 seconds" },
);

/** Child entity deletes take an ETag; `*` means "whatever the current one is". */
export const ANY_ETAG = "*";
