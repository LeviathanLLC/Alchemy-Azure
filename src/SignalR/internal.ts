/** Helpers shared by the SignalR and Web PubSub services (same ARM shape, `Microsoft.SignalRService`). */

export type ServiceSku = "Free_F1" | "Standard_S1" | "Premium_P1" | "Premium_P2";

/** The SKU body: tier follows from the name (`Free_F1` → `Free`). */
export const skuBody = (sku: ServiceSku, capacity: number) => ({
  name: sku,
  tier: sku.split("_")[0]!,
  capacity,
});

export const hasSystemIdentity = (resource: { identity?: { type?: string } }) =>
  String(resource.identity?.type ?? "").toLowerCase().includes("systemassigned");

export const sameText = (a: string | undefined, b: string | undefined) =>
  (a ?? "").toLowerCase() === (b ?? "").toLowerCase();

export const sortedList = (values: readonly string[] | undefined) => [...(values ?? [])].sort().join("\n");

/** Generated names: globally unique host name prefix, 3-63 letters, digits and `-`. */
export const SERVICE_NAME_RULES = { maxLength: 63, lowercase: true } as const;
