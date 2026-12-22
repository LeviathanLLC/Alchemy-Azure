import * as Layer from "effect/Layer";
import { AutoUpgradeProfile, AutoUpgradeProfileProvider } from "./AutoUpgradeProfile.ts";
import { Fleet, FleetProvider } from "./Fleet.ts";
import { FleetMember, FleetMemberProvider } from "./FleetMember.ts";
import { ManagedNamespace, ManagedNamespaceProvider } from "./ManagedNamespace.ts";
import { UpdateStrategy, UpdateStrategyProvider } from "./UpdateStrategy.ts";

/** Resource classes of this service. */
export const resources = [Fleet, FleetMember, UpdateStrategy, AutoUpgradeProfile, ManagedNamespace] as const;

/** Provider layers of this service. */
export const layers = () =>
  Layer.mergeAll(
    FleetProvider(),
    FleetMemberProvider(),
    UpdateStrategyProvider(),
    AutoUpgradeProfileProvider(),
    ManagedNamespaceProvider(),
  );
