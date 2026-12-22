import * as Layer from "effect/Layer";
import { RoleAssignment, RoleAssignmentProvider } from "./RoleAssignment.ts";
import { RoleDefinition, RoleDefinitionProvider } from "./RoleDefinition.ts";

/** Resource classes of this service. */
export const resources = [RoleDefinition, RoleAssignment] as const;

/** Provider layers of this service. */
export const layers = () => Layer.mergeAll(RoleDefinitionProvider(), RoleAssignmentProvider());
