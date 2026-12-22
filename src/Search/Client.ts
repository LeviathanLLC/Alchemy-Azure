import { SearchManagementClient } from "@azure/arm-search";
import { client } from "../Clients.ts";

export const searchClient = client(
  "search",
  (credential, subscriptionId, options) => new SearchManagementClient(credential, subscriptionId, options),
);
