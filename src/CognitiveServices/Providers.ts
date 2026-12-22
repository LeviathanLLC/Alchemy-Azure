import * as Layer from "effect/Layer";
import { Account, AccountProvider } from "./Account.ts";
import { Deployment, DeploymentProvider } from "./Deployment.ts";

/** Resource classes of this service. */
export const resources = [Account, Deployment] as const;

/** Provider layers of this service. */
export const layers = () => Layer.mergeAll(AccountProvider(), DeploymentProvider());
