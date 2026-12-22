import * as Redacted from "effect/Redacted";

/** The plain value of a possibly-`Redacted` value. */
export const reveal = <A>(value: A | Redacted.Redacted<A>): A =>
  Redacted.isRedacted(value) ? Redacted.value(value) : value;
