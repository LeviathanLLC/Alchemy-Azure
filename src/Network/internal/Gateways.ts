import { type AzureError, hasCode, nameOf, retryWhile } from "../../Arm.ts";

/**
 * Helpers shared by the firewall, application gateway and VPN gateway
 * resources: normalized views of name-referenced sub-resources, and retries
 * for Azure's serialized network writes.
 */

export const lower = (s: string | undefined | null) => (s ?? "").toLowerCase();

/** A sub-resource reference, as the lower-cased name it points at. */
export const ref = (sub: { id?: string } | undefined) => (sub?.id ? nameOf(sub.id).toLowerCase() : null);

export const byName = <T extends { name: string }>(xs: T[]) => [...xs].sort((a, b) => a.name.localeCompare(b.name));

export const sorted = (xs: readonly string[] | undefined) => [...(xs ?? [])].map((x) => x.toLowerCase()).sort();

/**
 * Writes to a virtual network and everything in it are serialized: a write
 * while another is running answers `AnotherOperationInProgress`, and under
 * load Azure throttles with `RetryableError`. Gateways and firewalls also
 * wait for the subnets and public IPs they use to finish provisioning.
 */
export const BUSY_CODES = [
  "AnotherOperationInProgress",
  "RetryableError",
  "ReferencedResourceNotProvisioned",
  "OperationNotAllowed",
  "PutSubnetOperationIsNotAllowedWhileAnotherOperationInProgress",
  "FirewallPolicyUpdateNotAllowedWhenUpdatingOrDeleting",
  "CannotModifyFirewallPolicyWhenFirewallIsInUpdatingState",
  "PublicIPAddressInUse",
] as const;

export const retryBusy = retryWhile(hasCode(...BUSY_CODES), { times: 30, spacing: "20 seconds" });

/** Deletes also wait for dependents that are going away (connections, firewalls) to release the resource. */
export const retryInUse = (...codes: string[]) =>
  retryWhile(hasCode(...BUSY_CODES, ...codes), { times: 45, spacing: "20 seconds" });

/**
 * A long-running create that ends in Azure's own `InternalServerError`
 * leaves the resource faulted; writing it again recovers it.
 */
export const retryInternalError = retryWhile(
  (e: AzureError) => hasCode("InternalServerError")(e) || /InternalServerError|faulted/i.test(e.message),
  { times: 2, spacing: "60 seconds" },
);
