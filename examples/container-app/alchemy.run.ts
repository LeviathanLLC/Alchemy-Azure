import * as Alchemy from "alchemy";
import * as Azure from "@leviathansoftware/alchemy-azure";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/**
 * A public Container App whose managed identity can write to a blob
 * container and read Key Vault secrets — no keys or connection strings.
 *
 *   AZURE_SUBSCRIPTION_ID=... bunx alchemy deploy   # uses `az login` via DefaultAzureCredential
 *   bunx alchemy destroy
 */
export default Alchemy.Stack(
  "AzureContainerApp",
  {
    providers: Azure.providers().pipe(Layer.provideMerge(Azure.location("eastus"))),
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    const group = yield* Azure.Resources.ResourceGroup("app");
    const resourceGroup = group.resourceGroupName;

    const identity = yield* Azure.ManagedIdentity.UserAssignedIdentity("app", { resourceGroup });

    const storage = yield* Azure.Storage.StorageAccount("files", {
      resourceGroup,
      allowSharedKeyAccess: false,
    });
    const uploads = yield* Azure.Storage.BlobContainer("uploads", {
      resourceGroup,
      storageAccount: storage.storageAccountName,
    });
    yield* Azure.Authorization.RoleAssignment("app-writes-uploads", {
      scope: uploads.containerId,
      roleDefinitionId: Azure.Authorization.BuiltInRole.StorageBlobDataContributor,
      principalId: identity.principalId,
      principalType: "ServicePrincipal",
    });

    const vault = yield* Azure.KeyVault.Vault("secrets", { resourceGroup, purgeOnDelete: true });
    yield* Azure.Authorization.RoleAssignment("app-reads-secrets", {
      scope: vault.vaultId,
      roleDefinitionId: Azure.Authorization.BuiltInRole.KeyVaultSecretsUser,
      principalId: identity.principalId,
      principalType: "ServicePrincipal",
    });

    const environment = yield* Azure.ContainerApps.ManagedEnvironment("env", { resourceGroup });
    const app = yield* Azure.ContainerApps.ContainerApp("web", {
      resourceGroup,
      environmentId: environment.environmentId,
      identity: { userAssigned: [identity.identityId] },
      containers: [
        {
          image: "mcr.microsoft.com/k8se/quickstart:latest",
          env: {
            AZURE_CLIENT_ID: identity.clientId,
            BLOB_ENDPOINT: storage.primaryEndpoints.blob,
            KEY_VAULT_URI: vault.vaultUri,
          },
        },
      ],
      ingress: { targetPort: 80 },
      scale: { minReplicas: 0, maxReplicas: 3 },
    });

    return {
      url: app.url,
      resourceGroup,
      storageAccount: storage.storageAccountName,
      vaultUri: vault.vaultUri,
    };
  }),
);
