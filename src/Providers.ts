import { CredentialsStoreLive } from "alchemy/Auth/Credentials";
import { ProfileStoreLive } from "alchemy/Auth/Profile";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { AzureAuth } from "./AuthProvider.ts";
import * as CognitiveServicesProviders from "./CognitiveServices/Providers.ts";
import * as ContainerInstanceProviders from "./ContainerInstance/Providers.ts";
import * as FrontDoorProviders from "./FrontDoor/Providers.ts";
import * as StorageProviders from "./Storage/Providers.ts";
import * as KeyVaultProviders from "./KeyVault/Providers.ts";
import * as WebProviders from "./Web/Providers.ts";
import * as ServiceBusProviders from "./ServiceBus/Providers.ts";
import * as EventGridProviders from "./EventGrid/Providers.ts";
import * as AppConfigurationProviders from "./AppConfiguration/Providers.ts";
import * as CostManagementProviders from "./CostManagement/Providers.ts";
import * as AuthorizationProviders from "./Authorization/Providers.ts";
import * as ContainerAppsProviders from "./ContainerApps/Providers.ts";
import * as CosmosDBProviders from "./CosmosDB/Providers.ts";
import * as CacheProviders from "./Cache/Providers.ts";
import * as MySQLProviders from "./MySQL/Providers.ts";
import * as ApiManagementProviders from "./ApiManagement/Providers.ts";
import * as SearchProviders from "./Search/Providers.ts";
import * as SignalRProviders from "./SignalR/Providers.ts";
import * as CommunicationProviders from "./Communication/Providers.ts";
import * as GovernanceProviders from "./Governance/Providers.ts";
import * as MonitorProviders from "./Monitor/Providers.ts";
import * as ComputeProviders from "./Compute/Providers.ts";
import * as ContainerRegistryProviders from "./ContainerRegistry/Providers.ts";
import * as ContainerServiceProviders from "./ContainerService/Providers.ts";
import * as DataProtectionProviders from "./DataProtection/Providers.ts";
import * as ContainerServiceFleetProviders from "./ContainerServiceFleet/Providers.ts";
import * as KubernetesConfigurationProviders from "./KubernetesConfiguration/Providers.ts";
import { AzureEnvironment, fromAuthProvider } from "./Environment.ts";
import * as EventHubsProviders from "./EventHubs/Providers.ts";
import * as FunctionsProviders from "./Functions/Providers.ts";
import * as NetworkProviders from "./Network/Providers.ts";
import * as PostgreSQLProviders from "./PostgreSQL/Providers.ts";
import * as SqlProviders from "./Sql/Providers.ts";
import {
  UserAssignedIdentity,
  UserAssignedIdentityProvider,
} from "./ManagedIdentity/UserAssignedIdentity.ts";
import {
  FederatedIdentityCredential,
  FederatedIdentityCredentialProvider,
} from "./ManagedIdentity/FederatedIdentityCredential.ts";
import { ResourceGroup, ResourceGroupProvider } from "./Resources/ResourceGroup.ts";

export class Providers extends Provider.ProviderCollection<Providers>()("Azure") {}

/** Every Azure resource type this package implements. */
export const resources = [
  ResourceGroup,
  UserAssignedIdentity,
  FederatedIdentityCredential,
  // Services that own a `<Service>/Providers.ts`: one spread each.
  ...NetworkProviders.resources,
  ...ContainerServiceProviders.resources,
  ...DataProtectionProviders.resources,
  ...ContainerServiceFleetProviders.resources,
  ...KubernetesConfigurationProviders.resources,
  ...ContainerRegistryProviders.resources,
  ...SqlProviders.resources,
  ...PostgreSQLProviders.resources,
  ...FunctionsProviders.resources,
  ...EventHubsProviders.resources,
  ...ComputeProviders.resources,
  ...MonitorProviders.resources,
  ...FrontDoorProviders.resources,
  ...ContainerInstanceProviders.resources,
  ...CognitiveServicesProviders.resources,
  ...StorageProviders.resources,
  ...KeyVaultProviders.resources,
  ...WebProviders.resources,
  ...ServiceBusProviders.resources,
  ...EventGridProviders.resources,
  ...AppConfigurationProviders.resources,
  ...CostManagementProviders.resources,
  ...AuthorizationProviders.resources,
  ...ContainerAppsProviders.resources,
  ...CosmosDBProviders.resources,
  ...CacheProviders.resources,
  ...MySQLProviders.resources,
  ...ApiManagementProviders.resources,
  ...SearchProviders.resources,
  ...SignalRProviders.resources,
  ...CommunicationProviders.resources,
  ...GovernanceProviders.resources,
] as const;

const providerLayers = () =>
  Layer.mergeAll(
    ResourceGroupProvider(),
    UserAssignedIdentityProvider(),
    FederatedIdentityCredentialProvider(),
    NetworkProviders.layers(),
    ContainerServiceProviders.layers(),
    DataProtectionProviders.layers(),
    ContainerServiceFleetProviders.layers(),
    KubernetesConfigurationProviders.layers(),
    ContainerRegistryProviders.layers(),
    SqlProviders.layers(),
    PostgreSQLProviders.layers(),
    FunctionsProviders.layers(),
    EventHubsProviders.layers(),
    ComputeProviders.layers(),
    MonitorProviders.layers(),
    FrontDoorProviders.layers(),
    ContainerInstanceProviders.layers(),
    CognitiveServicesProviders.layers(),
    StorageProviders.layers(),
    KeyVaultProviders.layers(),
    WebProviders.layers(),
    ServiceBusProviders.layers(),
    EventGridProviders.layers(),
    AppConfigurationProviders.layers(),
    CostManagementProviders.layers(),
    AuthorizationProviders.layers(),
    ContainerAppsProviders.layers(),
    CosmosDBProviders.layers(),
    CacheProviders.layers(),
    MySQLProviders.layers(),
    ApiManagementProviders.layers(),
    SearchProviders.layers(),
    SignalRProviders.layers(),
    CommunicationProviders.layers(),
    GovernanceProviders.layers(),
  );

/**
 * The Azure environment: an `AzureEnvironment` provided from outside
 * (`Azure.fromCredential`, `Azure.fromDefaultCredential`) wins; otherwise it
 * comes from the Alchemy profile / `AZURE_SUBSCRIPTION_ID`.
 */
const azureLive = Layer.unwrap(
  Effect.serviceOption(AzureEnvironment).pipe(
    Effect.map((provided) =>
      Option.isSome(provided)
        ? Layer.succeed(AzureEnvironment, provided.value)
        : fromAuthProvider().pipe(
            Layer.provideMerge(ProfileStoreLive),
            Layer.provideMerge(CredentialsStoreLive),
          ),
    ),
  ),
).pipe(Layer.provideMerge(AzureAuth));

/**
 * A layer that registers every Azure resource provider, the `Azure` auth
 * provider and the resolved {@link AzureEnvironment}. Include it in your
 * stack's `providers`.
 *
 * By default credentials come from the selected Alchemy profile (configure
 * with `alchemy login`), or in CI from `AZURE_SUBSCRIPTION_ID` plus anything
 * `DefaultAzureCredential` picks up (`AZURE_CLIENT_ID`/`AZURE_TENANT_ID`/
 * `AZURE_CLIENT_SECRET`, workload identity, managed identity, `az login`).
 *
 * @example
 * ```typescript
 * import * as Alchemy from "alchemy";
 * import * as Azure from "@leviathansoftware/alchemy-azure";
 * import * as Effect from "effect/Effect";
 * import * as Layer from "effect/Layer";
 *
 * export default Alchemy.Stack(
 *   "MyStack",
 *   {
 *     providers: Azure.providers().pipe(Layer.provideMerge(Azure.location("westeurope"))),
 *     state: Alchemy.localState(),
 *   },
 *   Effect.gen(function* () {
 *     const group = yield* Azure.Resources.ResourceGroup("app");
 *     return { group: group.resourceGroupName };
 *   }),
 * );
 * ```
 */
export const providers = () =>
  Layer.effect(Providers, Provider.collection([...resources])).pipe(
    Layer.provideMerge(providerLayers()),
    Layer.provideMerge(azureLive),
    // Credential problems surface when a provider first needs credentials
    // (the environment is resolved lazily); building the layer can't fail.
    Layer.orDie,
  );
