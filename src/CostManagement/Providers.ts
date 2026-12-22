import * as Layer from "effect/Layer";
import { Budget, BudgetProvider } from "./Budget.ts";

/** Resource classes of this service. */
export const resources = [Budget] as const;

/** Provider layers of this service. */
export const layers = () => Layer.mergeAll(BudgetProvider());
