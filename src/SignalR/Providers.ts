import * as Layer from "effect/Layer";
import { SignalR, SignalRProvider } from "./SignalR.ts";
import { WebPubSub, WebPubSubProvider } from "./WebPubSub.ts";
import { WebPubSubHub, WebPubSubHubProvider } from "./WebPubSubHub.ts";

/** Resource classes of this service. */
export const resources = [SignalR, WebPubSub, WebPubSubHub] as const;

/** Provider layers of this service. */
export const layers = () => Layer.mergeAll(SignalRProvider(), WebPubSubProvider(), WebPubSubHubProvider());
