import * as Layer from "effect/Layer";
import { ContainerGroup, ContainerGroupProvider } from "./ContainerGroup.ts";

/** Resource classes of this service. */
export const resources = [ContainerGroup] as const;

/** Provider layers of this service. */
export const layers = () => Layer.mergeAll(ContainerGroupProvider());
