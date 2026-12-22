import * as Layer from "effect/Layer";
import { Configuration, ConfigurationProvider } from "./Configuration.ts";
import { Database, DatabaseProvider } from "./Database.ts";
import { FirewallRule, FirewallRuleProvider } from "./FirewallRule.ts";
import { Server, ServerProvider } from "./Server.ts";

/** Resource classes of this service. */
export const resources = [Server, Database, FirewallRule, Configuration] as const;

/** Provider layers of this service. */
export const layers = () =>
  Layer.mergeAll(ServerProvider(), DatabaseProvider(), FirewallRuleProvider(), ConfigurationProvider());
