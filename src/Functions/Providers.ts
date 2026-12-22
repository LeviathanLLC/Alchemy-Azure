import * as Layer from "effect/Layer";
import { FlexConsumptionPlan, FlexConsumptionPlanProvider } from "./FlexConsumptionPlan.ts";
import { FunctionApp, FunctionAppProvider } from "./FunctionApp.ts";

/** Resource classes of this service. */
export const resources = [FlexConsumptionPlan, FunctionApp] as const;

/** Provider layers of this service. */
export const layers = () => Layer.mergeAll(FlexConsumptionPlanProvider(), FunctionAppProvider());
