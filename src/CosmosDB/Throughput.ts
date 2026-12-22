/** Provisioned throughput of a Cosmos DB SQL database or container (not for serverless accounts). */
export type Throughput =
  /** Fixed request units per second (400 minimum). */
  | { readonly manual: number }
  /** Autoscale between 10% of `max` and `max` RU/s (1000 minimum). */
  | { readonly autoscaleMax: number };

export const throughputOptions = (t: Throughput | undefined) =>
  t === undefined
    ? undefined
    : "manual" in t
      ? { throughput: t.manual }
      : { autoscaleSettings: { maxThroughput: t.autoscaleMax } };

export const throughputResource = (t: Throughput) =>
  "manual" in t ? { throughput: t.manual } : { autoscaleSettings: { maxThroughput: t.autoscaleMax } };

/** Whether observed throughput settings match the desired ones. */
export const throughputMatches = (
  observed: { throughput?: number; autoscaleSettings?: { maxThroughput?: number } } | undefined,
  desired: Throughput,
) =>
  "manual" in desired
    ? observed?.throughput === desired.manual && observed.autoscaleSettings?.maxThroughput === undefined
    : observed?.autoscaleSettings?.maxThroughput === desired.autoscaleMax;
