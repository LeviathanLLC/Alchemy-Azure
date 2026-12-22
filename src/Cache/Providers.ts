import * as Layer from "effect/Layer";
import { AccessPolicyAssignment, AccessPolicyAssignmentProvider } from "./AccessPolicyAssignment.ts";
import { FirewallRule, FirewallRuleProvider } from "./FirewallRule.ts";
import { ManagedRedis, ManagedRedisProvider } from "./ManagedRedis.ts";
import { Redis, RedisProvider } from "./Redis.ts";

/** Resource classes of this service. */
export const resources = [ManagedRedis, AccessPolicyAssignment, Redis, FirewallRule] as const;

/** Provider layers of this service. */
export const layers = () =>
  Layer.mergeAll(ManagedRedisProvider(), AccessPolicyAssignmentProvider(), RedisProvider(), FirewallRuleProvider());
