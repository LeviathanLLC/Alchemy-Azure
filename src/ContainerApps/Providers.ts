import * as Layer from "effect/Layer";
import { ContainerApp, ContainerAppProvider } from "./ContainerApp.ts";
import { DaprComponent, DaprComponentProvider } from "./DaprComponent.ts";
import { Job, JobProvider } from "./Job.ts";
import { ManagedEnvironment, ManagedEnvironmentProvider } from "./ManagedEnvironment.ts";
import { ManagedEnvironmentStorage, ManagedEnvironmentStorageProvider } from "./ManagedEnvironmentStorage.ts";

/** Resource classes of this service. */
export const resources = [ManagedEnvironment, ContainerApp, Job, DaprComponent, ManagedEnvironmentStorage] as const;

/** Provider layers of this service. */
export const layers = () =>
  Layer.mergeAll(
    ManagedEnvironmentProvider(),
    ContainerAppProvider(),
    JobProvider(),
    DaprComponentProvider(),
    ManagedEnvironmentStorageProvider(),
  );
