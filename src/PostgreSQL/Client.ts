import { PostgreSQLManagementFlexibleServerClient } from "@azure/arm-postgresql-flexible";
import { client } from "../Clients.ts";

/** `@azure/arm-postgresql-flexible` client for the current Azure environment. */
export const postgresClient = client(
  "postgresql-flexible",
  (c, s, o) => new PostgreSQLManagementFlexibleServerClient(c, s, o),
);
