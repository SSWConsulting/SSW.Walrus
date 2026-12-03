// Dashboard Storage - the private `reports` container the Walrus portal serves the survey
// dashboards from, after an SSW sign-in. Separate from the survey-inbox / survey-results account.
//
// The public static website ($web) holds only redirect pages at the old dashboard links,
// written by scripts/migrate-dashboards.js. It must stay enabled (a data-plane setting the
// deploy workflow applies) so those old links keep working.

@description('Project name prefix')
param project string

@description('Environment name')
param environment string

@description('Azure region')
param location string = resourceGroup().location

@description('Cost category tag')
param costCategoryTag object

@description('Principal ID of the managed identity that uploads dashboards')
param managedIdentityPrincipalId string

// Storage account names: 3-24 chars, lowercase alphanumeric only
var baseName = toLower(replace('sa${project}${environment}web', '-', ''))
var name = length(baseName) > 24 ? substring(baseName, 0, 24) : baseName

// Storage Blob Data Contributor - the job uploads dashboards; the portal reads them
var blobDataContributorRoleId = 'ba92f5b4-2d11-453d-a403-e96b0029c9fe'

resource storageAccount 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: name
  location: location
  tags: costCategoryTag
  kind: 'StorageV2'
  sku: {
    name: 'Standard_LRS'
  }
  properties: {
    accessTier: 'Hot'
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
    // The static website endpoint does not need anonymous blob access.
    allowBlobPublicAccess: false
  }
}

resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: storageAccount
  name: 'default'
}

resource reports 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobService
  name: 'reports'
  properties: {
    publicAccess: 'None'
  }
}

resource blobContributorRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(storageAccount.id, managedIdentityPrincipalId, blobDataContributorRoleId)
  scope: storageAccount
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', blobDataContributorRoleId)
    principalId: managedIdentityPrincipalId
    principalType: 'ServicePrincipal'
  }
}

output name string = storageAccount.name
output reportsContainer string = reports.name
output staticWebsiteHost string = replace(replace(storageAccount.properties.primaryEndpoints.web, 'https://', ''), '/', '')
output blobEndpoint string = storageAccount.properties.primaryEndpoints.blob
