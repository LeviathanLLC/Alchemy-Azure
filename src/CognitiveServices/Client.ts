import { CognitiveServicesManagementClient } from "@azure/arm-cognitiveservices";
import { client } from "../Clients.ts";

export const cognitiveClient = client(
  "cognitiveservices",
  (credential, subscriptionId, options) => new CognitiveServicesManagementClient(credential, subscriptionId, options),
);
