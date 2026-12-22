import { CdnManagementClient } from "@azure/arm-cdn";
import { client } from "../Clients.ts";

export const cdnClient = client(
  "cdn",
  (credential, subscriptionId, options) => new CdnManagementClient(credential, subscriptionId, options),
);

/** Front Door child resources of one profile are serialized by Azure: retry the losers. */
export const busyCodes = ["Conflict", "AnotherOperationInProgress", "ResourceBusy", "OperationNotAllowed"];

/**
 * Front Door's own transient failures ("Sorry, it looks like there was an
 * error on our end"), seen on custom domains created right after their profile.
 */
export const isTransient = (error: { code?: string; message: string }) =>
  (error.code !== undefined && busyCodes.includes(error.code)) ||
  /AfdDomainValidationFailedOnKeyVaultException|error on our end/i.test(error.message);
