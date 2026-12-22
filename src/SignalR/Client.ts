import { SignalRManagementClient } from "@azure/arm-signalr";
import { WebPubSubManagementClient } from "@azure/arm-webpubsub";
import { client } from "../Clients.ts";

export const signalRClient = client(
  "signalr",
  (credential, subscriptionId, options) => new SignalRManagementClient(credential, subscriptionId, options),
);

export const webPubSubClient = client(
  "webpubsub",
  (credential, subscriptionId, options) => new WebPubSubManagementClient(credential, subscriptionId, options),
);
