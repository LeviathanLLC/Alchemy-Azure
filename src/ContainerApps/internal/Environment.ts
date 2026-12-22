/** Parse an environment ARM ID: `/subscriptions/<s>/resourceGroups/<g>/providers/Microsoft.App/managedEnvironments/<name>`. */
export const parseEnvironmentId = (environmentId: string) => {
  const match = environmentId.match(/\/resourceGroups\/([^/]+)\/providers\/Microsoft\.App\/managedEnvironments\/([^/]+)$/i);
  if (!match) throw new Error(`Not a Container Apps environment ID: ${environmentId}`);
  return { resourceGroup: match[1]!, name: match[2]! };
};
