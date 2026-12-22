import * as Layer from "effect/Layer";
import { EventSubscription, EventSubscriptionProvider } from "./EventSubscription.ts";
import { SystemTopic, SystemTopicProvider } from "./SystemTopic.ts";
import { Topic, TopicProvider } from "./Topic.ts";

/** Resource classes of this service. */
export const resources = [Topic, SystemTopic, EventSubscription] as const;

/** Provider layers of this service. */
export const layers = () => Layer.mergeAll(TopicProvider(), SystemTopicProvider(), EventSubscriptionProvider());
