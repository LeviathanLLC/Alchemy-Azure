import { RedisManagementClient } from "@azure/arm-rediscache";
import { RedisEnterpriseManagementClient } from "@azure/arm-redisenterprisecache";
import { client } from "../Clients.ts";

/** Azure Managed Redis (`Microsoft.Cache/redisEnterprise`). */
export const redisEnterpriseClient = client(
  "redisenterprise",
  (credential, subscriptionId, options) => new RedisEnterpriseManagementClient(credential, subscriptionId, options),
);

/** Classic Azure Cache for Redis (`Microsoft.Cache/redis`). */
export const redisCacheClient = client(
  "rediscache",
  (credential, subscriptionId, options) => new RedisManagementClient(credential, subscriptionId, options),
);
