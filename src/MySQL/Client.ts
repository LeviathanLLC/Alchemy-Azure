import { MySQLManagementFlexibleServerClient } from "@azure/arm-mysql-flexible";
import type { AdditionalPolicyConfig } from "@azure/core-client";
import { client } from "../Clients.ts";

/**
 * The newest stable `@azure/arm-mysql-flexible` (3.1) speaks API 2021-05-01,
 * which fails to create MySQL 8.4 servers (an opaque `InternalServerError`
 * minutes in), and its `apiVersion` client option is ignored. The wire
 * format of the fields used here is unchanged in the GA API 2023-12-30, so
 * this policy moves the client's requests to it.
 */
export const MYSQL_API_VERSION = "2023-12-30";

export const mysqlApiVersionPolicy: AdditionalPolicyConfig = {
  position: "perCall",
  policy: {
    name: "alchemyMySqlApiVersion",
    sendRequest: (request, next) => {
      const url = new URL(request.url);
      if (url.searchParams.get("api-version") === "2021-05-01" && /\/Microsoft\.DBforMySQL\//i.test(url.pathname)) {
        url.searchParams.set("api-version", MYSQL_API_VERSION);
        request.url = url.toString();
      }
      return next(request);
    },
  },
};

/** `@azure/arm-mysql-flexible` client for the current Azure environment. */
export const mysqlClient = client(
  "mysql-flexible",
  (c, s, o) =>
    new MySQLManagementFlexibleServerClient(c, s, {
      ...o,
      additionalPolicies: [...(o.additionalPolicies ?? []), mysqlApiVersionPolicy],
    }),
);
