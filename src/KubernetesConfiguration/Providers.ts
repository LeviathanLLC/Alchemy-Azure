import * as Layer from "effect/Layer";
import { Extension, ExtensionProvider } from "./Extension.ts";
import { FluxConfiguration, FluxConfigurationProvider } from "./FluxConfiguration.ts";

/** Resource classes of this service. */
export const resources = [Extension, FluxConfiguration] as const;

/** Provider layers of this service. */
export const layers = () => Layer.mergeAll(ExtensionProvider(), FluxConfigurationProvider());
