import * as Layer from "effect/Layer";
import { ConfigurationStore, ConfigurationStoreProvider } from "./ConfigurationStore.ts";
import { KeyValue, KeyValueProvider } from "./KeyValue.ts";

/** Resource classes of this service. */
export const resources = [ConfigurationStore, KeyValue] as const;

/** Provider layers of this service. */
export const layers = () => Layer.mergeAll(ConfigurationStoreProvider(), KeyValueProvider());
