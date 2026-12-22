import * as Layer from "effect/Layer";
import { Namespace, NamespaceProvider } from "./Namespace.ts";
import { Queue, QueueProvider } from "./Queue.ts";
import { Subscription, SubscriptionProvider } from "./Subscription.ts";
import { Topic, TopicProvider } from "./Topic.ts";

/** Resource classes of this service. */
export const resources = [Namespace, Queue, Topic, Subscription] as const;

/** Provider layers of this service. */
export const layers = () => Layer.mergeAll(NamespaceProvider(), QueueProvider(), TopicProvider(), SubscriptionProvider());
