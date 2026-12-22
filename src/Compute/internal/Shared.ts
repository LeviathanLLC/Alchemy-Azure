import type { VirtualMachineIdentity } from "@azure/arm-compute";

/** A Linux marketplace image. */
export interface VirtualMachineImage {
  publisher: string;
  offer: string;
  sku: string;
  /** @default "latest" */
  version?: string;
}

/** Ubuntu Server 24.04 LTS. */
export const DEFAULT_IMAGE: VirtualMachineImage = {
  publisher: "Canonical",
  offer: "ubuntu-24_04-lts",
  sku: "server",
  version: "latest",
};

/** Default size: the cheapest general-purpose burstable v2 size. */
export const DEFAULT_SIZE = "Standard_B2ats_v2";

export const imageReference = (image: VirtualMachineImage | undefined) => {
  const merged = { ...DEFAULT_IMAGE, ...image };
  return {
    publisher: merged.publisher,
    offer: merged.offer,
    sku: merged.sku,
    version: merged.version ?? "latest",
  };
};

export const base64 = (text: string | undefined) =>
  text === undefined ? undefined : Buffer.from(text).toString("base64");

export const sameId = (a: string | undefined, b: string | undefined) =>
  (a ?? "").toLowerCase() === (b ?? "").toLowerCase();

/** IDs (or `{ id }` objects) lower-cased and sorted, for order-insensitive comparison. */
export const sortedIds = (list: Array<{ id?: string } | string> | undefined) =>
  (list ?? []).map((x) => (typeof x === "string" ? x : (x.id ?? "")).toLowerCase()).sort();

export interface ManagedIdentityProps {
  /** Enable the system-assigned identity. */
  systemAssigned?: boolean;
  /** ARM IDs of user-assigned identities. */
  userAssigned?: string[];
}

export const identityFor = (identity: ManagedIdentityProps | undefined): VirtualMachineIdentity => {
  const system = identity?.systemAssigned === true;
  const users = identity?.userAssigned ?? [];
  const type =
    system && users.length > 0
      ? "SystemAssigned, UserAssigned"
      : system
        ? "SystemAssigned"
        : users.length > 0
          ? "UserAssigned"
          : "None";
  return {
    type,
    userAssignedIdentities: users.length > 0 ? Object.fromEntries(users.map((id) => [id, {}])) : undefined,
  };
};

export const identityMatches = (
  observed: { type?: string; userAssignedIdentities?: Record<string, unknown> } | undefined,
  desired: VirtualMachineIdentity,
) => {
  const normalize = (t: string | undefined) => (t ?? "None").replace(/\s/g, "").toLowerCase();
  if (normalize(observed?.type) !== normalize(desired.type)) return false;
  const keys = (r: Record<string, unknown> | undefined) =>
    JSON.stringify(Object.keys(r ?? {}).map((k) => k.toLowerCase()).sort());
  return keys(observed?.userAssignedIdentities) === keys(desired.userAssignedIdentities);
};

/** Linux OS profile for a VM or a scale set model. */
export const linuxOsProfile = (o: {
  computerName?: string;
  computerNamePrefix?: string;
  adminUsername: string;
  adminPassword: string | undefined;
  sshPublicKey: string | undefined;
  customData: string | undefined;
}) => ({
  ...(o.computerName !== undefined ? { computerName: o.computerName } : {}),
  ...(o.computerNamePrefix !== undefined ? { computerNamePrefix: o.computerNamePrefix } : {}),
  adminUsername: o.adminUsername,
  adminPassword: o.adminPassword,
  customData: base64(o.customData),
  linuxConfiguration: {
    disablePasswordAuthentication: o.adminPassword === undefined,
    ssh: o.sshPublicKey
      ? { publicKeys: [{ path: `/home/${o.adminUsername}/.ssh/authorized_keys`, keyData: o.sshPublicKey }] }
      : undefined,
  },
});
