import { SqlManagementClient } from "@azure/arm-sql";
import { client } from "../Clients.ts";

/** `@azure/arm-sql` client for the current Azure environment. */
export const sqlClient = client("sql", (c, s, o) => new SqlManagementClient(c, s, o));
