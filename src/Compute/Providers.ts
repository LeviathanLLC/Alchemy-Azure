import * as Layer from "effect/Layer";
import { AvailabilitySet, AvailabilitySetProvider } from "./AvailabilitySet.ts";
import { ManagedDisk, ManagedDiskProvider } from "./ManagedDisk.ts";
import { VirtualMachine, VirtualMachineProvider } from "./VirtualMachine.ts";
import { VirtualMachineScaleSet, VirtualMachineScaleSetProvider } from "./VirtualMachineScaleSet.ts";

/** Resource classes of this service. */
export const resources = [ManagedDisk, AvailabilitySet, VirtualMachine, VirtualMachineScaleSet] as const;

/** Provider layers of this service. */
export const layers = () =>
  Layer.mergeAll(
    ManagedDiskProvider(),
    AvailabilitySetProvider(),
    VirtualMachineProvider(),
    VirtualMachineScaleSetProvider(),
  );
