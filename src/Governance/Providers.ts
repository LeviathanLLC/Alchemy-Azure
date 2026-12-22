import * as Layer from "effect/Layer";
import { ManagementLock, ManagementLockProvider } from "./ManagementLock.ts";
import { PolicyAssignment, PolicyAssignmentProvider } from "./PolicyAssignment.ts";
import { PolicyDefinition, PolicyDefinitionProvider } from "./PolicyDefinition.ts";

/** Resource classes of this service. */
export const resources = [ManagementLock, PolicyDefinition, PolicyAssignment] as const;

/** Provider layers of this service. */
export const layers = () =>
  Layer.mergeAll(ManagementLockProvider(), PolicyDefinitionProvider(), PolicyAssignmentProvider());
