import * as Layer from "effect/Layer";
import { Image, ImageProvider } from "./Image.ts";
import { Registry, RegistryProvider } from "./Registry.ts";

/** Resource classes of this service. */
export const resources = [Registry, Image] as const;

/** Provider layers of this service. */
export const layers = () => Layer.mergeAll(RegistryProvider(), ImageProvider());
