import * as Layer from "effect/Layer";
import { AppServicePlan, AppServicePlanProvider } from "./AppServicePlan.ts";
import { CertificateBinding, CertificateBindingProvider } from "./CertificateBinding.ts";
import { DeploymentSlot, DeploymentSlotProvider } from "./DeploymentSlot.ts";
import { HostnameBinding, HostnameBindingProvider } from "./HostnameBinding.ts";
import { ManagedCertificate, ManagedCertificateProvider } from "./ManagedCertificate.ts";
import { StaticSite, StaticSiteProvider } from "./StaticSite.ts";
import { WebApp, WebAppProvider } from "./WebApp.ts";

/** Resource classes of this service. */
export const resources = [
  AppServicePlan,
  WebApp,
  StaticSite,
  DeploymentSlot,
  HostnameBinding,
  ManagedCertificate,
  CertificateBinding,
] as const;

/** Provider layers of this service. */
export const layers = () =>
  Layer.mergeAll(
    AppServicePlanProvider(),
    WebAppProvider(),
    StaticSiteProvider(),
    DeploymentSlotProvider(),
    HostnameBindingProvider(),
    ManagedCertificateProvider(),
    CertificateBindingProvider(),
  );
