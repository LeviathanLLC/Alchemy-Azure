/**
 * IDs of the Event Hubs data-plane built-in roles, for
 * `Azure.Authorization.RoleAssignment`'s `roleDefinitionId`.
 *
 * @see https://learn.microsoft.com/azure/role-based-access-control/built-in-roles/analytics
 */
export const EventHubsRole = {
  AzureEventHubsDataOwner: "f526a384-b230-433a-b45c-95f59c4a2dec",
  AzureEventHubsDataSender: "2b629674-e913-4c01-ae53-ef4638d8f975",
  AzureEventHubsDataReceiver: "a638d3c7-ab3a-418d-83e6-5f17a39d4fde",
} as const;

export type EventHubsRole = (typeof EventHubsRole)[keyof typeof EventHubsRole];
