import * as Layer from "effect/Layer";
import { AgentPool, AgentPoolProvider } from "./AgentPool.ts";
import { IdentityBinding, IdentityBindingProvider } from "./IdentityBinding.ts";
import { MaintenanceConfiguration, MaintenanceConfigurationProvider } from "./MaintenanceConfiguration.ts";
import { ManagedCluster, ManagedClusterProvider } from "./ManagedCluster.ts";
import { ManagedNamespace, ManagedNamespaceProvider } from "./ManagedNamespace.ts";
import { Snapshot, SnapshotProvider } from "./Snapshot.ts";
import { TrustedAccessRoleBinding, TrustedAccessRoleBindingProvider } from "./TrustedAccessRoleBinding.ts";

/** Resource classes of this service. */
export const resources = [
  ManagedCluster,
  AgentPool,
  MaintenanceConfiguration,
  TrustedAccessRoleBinding,
  ManagedNamespace,
  Snapshot,
  IdentityBinding,
] as const;

/** Provider layers of this service. */
export const layers = () =>
  Layer.mergeAll(
    ManagedClusterProvider(),
    AgentPoolProvider(),
    MaintenanceConfigurationProvider(),
    TrustedAccessRoleBindingProvider(),
    ManagedNamespaceProvider(),
    SnapshotProvider(),
    IdentityBindingProvider(),
  );
