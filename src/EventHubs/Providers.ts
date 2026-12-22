import * as Layer from "effect/Layer";
import { ConsumerGroup, ConsumerGroupProvider } from "./ConsumerGroup.ts";
import { EventHub, EventHubProvider } from "./EventHub.ts";
import { Namespace, NamespaceProvider } from "./Namespace.ts";

/** Resource classes of this service. */
export const resources = [Namespace, EventHub, ConsumerGroup] as const;

/** Provider layers of this service. */
export const layers = () =>
  Layer.mergeAll(NamespaceProvider(), EventHubProvider(), ConsumerGroupProvider());
