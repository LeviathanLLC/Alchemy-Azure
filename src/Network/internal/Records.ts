/**
 * Record data shared by public (`Azure.Network.DnsRecordSet`) and private
 * (`Azure.Network.PrivateDnsRecordSet`) record sets: both SDKs use the same
 * field names (`aRecords`, `cnameRecord`, `txtRecords`, ...).
 */

export interface MxRecordValue {
  preference: number;
  exchange: string;
}

export interface SrvRecordValue {
  priority: number;
  weight: number;
  port: number;
  target: string;
}

export interface CaaRecordValue {
  flags: number;
  tag: "issue" | "issuewild" | "iodef";
  value: string;
}

/** Record types and their data, common to public and private zones. */
export type CommonRecords =
  /** IPv4 addresses. */
  | { type: "A"; records: string[] }
  /** IPv6 addresses. */
  | { type: "AAAA"; records: string[] }
  /** The canonical name the record points to. */
  | { type: "CNAME"; records: string }
  | { type: "MX"; records: MxRecordValue[] }
  /** PTR target names. */
  | { type: "PTR"; records: string[] }
  | { type: "SRV"; records: SrvRecordValue[] }
  /** One string per TXT record; values over 255 characters are split as DNS requires. */
  | { type: "TXT"; records: string[] };

/** Public zones add CAA, NS (delegating a subdomain) and alias records. */
export type PublicRecords =
  | CommonRecords
  | { type: "CAA"; records: CaaRecordValue[] }
  /** Name servers of a delegated subdomain. */
  | { type: "NS"; records: string[] }
  /**
   * An alias record: follows an Azure resource's address (a public IP,
   * Front Door endpoint, Traffic Manager profile), also at the zone apex.
   */
  | { type: "A" | "AAAA" | "CNAME"; targetResourceId: string; records?: undefined };

export type RecordType = "A" | "AAAA" | "CNAME" | "MX" | "PTR" | "SRV" | "TXT" | "CAA" | "NS";

/** The SDK fields both record set models share. */
export interface SdkRecordFields {
  aRecords?: Array<{ ipv4Address?: string }>;
  aaaaRecords?: Array<{ ipv6Address?: string }>;
  cnameRecord?: { cname?: string };
  mxRecords?: Array<{ preference?: number; exchange?: string }>;
  ptrRecords?: Array<{ ptrdname?: string }>;
  srvRecords?: Array<{ priority?: number; weight?: number; port?: number; target?: string }>;
  txtRecords?: Array<{ value?: string[] }>;
  caaRecords?: Array<{ flags?: number; tag?: string; value?: string }>;
  nsRecords?: Array<{ nsdname?: string }>;
  targetResource?: { id?: string };
}

const chunks = (value: string) => {
  const out: string[] = [];
  for (let i = 0; i < value.length; i += 255) out.push(value.slice(i, i + 255));
  return out.length > 0 ? out : [""];
};

/** The SDK record fields for desired record data. */
export const toSdkRecords = (data: { type: RecordType; records?: unknown; targetResourceId?: string }): SdkRecordFields => {
  if (data.targetResourceId !== undefined) return { targetResource: { id: data.targetResourceId } };
  const r = data.records as never;
  switch (data.type) {
    case "A":
      return { aRecords: (r as string[]).map((ipv4Address) => ({ ipv4Address })) };
    case "AAAA":
      return { aaaaRecords: (r as string[]).map((ipv6Address) => ({ ipv6Address })) };
    case "CNAME":
      return { cnameRecord: { cname: r as string } };
    case "MX":
      return { mxRecords: (r as MxRecordValue[]).map((x) => ({ ...x })) };
    case "PTR":
      return { ptrRecords: (r as string[]).map((ptrdname) => ({ ptrdname })) };
    case "SRV":
      return { srvRecords: (r as SrvRecordValue[]).map((x) => ({ ...x })) };
    case "TXT":
      return { txtRecords: (r as string[]).map((v) => ({ value: chunks(v) })) };
    case "CAA":
      return { caaRecords: (r as CaaRecordValue[]).map((x) => ({ ...x })) };
    case "NS":
      return { nsRecords: (r as string[]).map((nsdname) => ({ nsdname })) };
  }
};

const lowerDot = (s: string | undefined) => (s ?? "").toLowerCase().replace(/\.$/, "");

/** A normalized, order-independent view of a record set's data for one type. */
export const recordsView = (type: RecordType, s: SdkRecordFields) => {
  const sorted = (xs: string[]) => JSON.stringify([...xs].sort());
  const target = s.targetResource?.id ? `alias:${s.targetResource.id.toLowerCase()}` : "";
  switch (type) {
    case "A":
      return target + sorted((s.aRecords ?? []).map((x) => x.ipv4Address ?? ""));
    case "AAAA":
      return target + sorted((s.aaaaRecords ?? []).map((x) => (x.ipv6Address ?? "").toLowerCase()));
    case "CNAME":
      return target + lowerDot(s.cnameRecord?.cname);
    case "MX":
      return sorted((s.mxRecords ?? []).map((x) => `${x.preference} ${lowerDot(x.exchange)}`));
    case "PTR":
      return sorted((s.ptrRecords ?? []).map((x) => lowerDot(x.ptrdname)));
    case "SRV":
      return sorted((s.srvRecords ?? []).map((x) => `${x.priority} ${x.weight} ${x.port} ${lowerDot(x.target)}`));
    case "TXT":
      return sorted((s.txtRecords ?? []).map((x) => (x.value ?? []).join("")));
    case "CAA":
      return sorted((s.caaRecords ?? []).map((x) => `${x.flags} ${x.tag} ${x.value}`));
    case "NS":
      return sorted((s.nsRecords ?? []).map((x) => lowerDot(x.nsdname)));
  }
};

/** Fully qualified name of a record (`@` is the zone apex). */
export const fqdnOf = (name: string, zone: string) => (name === "@" ? zone : `${name}.${zone}`);
