import { createHmac } from "node:crypto";

/**
 * Digest of a write-only secret, stored in a tag so a rotation is
 * detectable. Tags are readable by anyone with Reader on the resource, so
 * this is an HMAC keyed by the resource's instance ID, which lives in
 * Alchemy state and not on Azure: a tag reader can't test guesses offline.
 */
export const secretDigest = (instanceId: string, secret: string) =>
  createHmac("sha256", instanceId).update(secret).digest("hex").slice(0, 32);
