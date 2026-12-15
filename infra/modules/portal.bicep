// Walrus portal - App Service web app that signs SSW staff in with SSW IdentityServer
// and serves the survey dashboards from the private `reports` container (portal/).
//
// One-off before the first deploy: the app reads its cookie key from Key Vault.
//   az keyvault secret set --vault-name kv-walrus-<env> --name portal-session-key \
//     --value "$(openssl rand -base64 32)"
// Rotating that secret signs everyone out.

@description('Project name prefix')
param project string

@description('Environment name')
param environment string

@description('Azure region')
param location string

@description('Cost category tag')
param costCategoryTag object

@description('The portal\'s own user-assigned identity (Blob Data Reader on reports + data, Key Vault Secrets User)')
param managedIdentityId string

@description('User-assigned managed identity client ID')
param managedIdentityClientId string

@description('Key Vault URI, e.g. https://kv-walrus-staging.vault.azure.net/')
param keyVaultUrl string

@description('Dashboard storage account holding the private reports container')
param dashboardStorageAccountName string

@description('Private container the dashboards are uploaded to')
param dashboardContainer string

@description('Private container holding walrus.db (the cross-survey pages read it)')
param dataContainer string

@description('Canonical portal origin. Must match the redirect URI registered in IdentityServer.')
param portalOrigin string

@description('SSW IdentityServer issuer')
param identityServerIssuer string

@description('OIDC client ID registered in SSW IdentityServer')
param oidcClientId string

@description('YakShaver Anywhere public widget key (yak_pub_...). Empty = no "Report a bug" widget.')
param yakShaverEmbedKey string = ''

@description('Log Analytics workspace that receives the portal console and HTTP logs')
param logAnalyticsWorkspaceId string

@description('App Service plan SKU')
param skuName string = 'B1'

var appName = 'app-${project}-portal-${environment}'
var defaultHost = '${appName}.azurewebsites.net'
var originHost = replace(portalOrigin, 'https://', '')

resource plan 'Microsoft.Web/serverfarms@2023-12-01' = {
  name: 'plan-${project}-portal-${environment}'
  location: location
  tags: costCategoryTag
  kind: 'linux'
  sku: {
    name: skuName
  }
  properties: {
    reserved: true
  }
}

resource app 'Microsoft.Web/sites@2023-12-01' = {
  name: appName
  location: location
  tags: costCategoryTag
  kind: 'app,linux'
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${managedIdentityId}': {}
    }
  }
  properties: {
    serverFarmId: plan.id
    httpsOnly: true
    clientAffinityEnabled: false
    keyVaultReferenceIdentity: managedIdentityId
    siteConfig: {
      linuxFxVersion: 'NODE|22-lts'
      // The deploy workflow ships node_modules inside the zip; nothing builds on the server.
      appCommandLine: 'node src/server.js'
      alwaysOn: true
      minTlsVersion: '1.2'
      ftpsState: 'Disabled'
      http20Enabled: true
      healthCheckPath: '/healthz'
      appSettings: [
        { name: 'WEBSITE_RUN_FROM_PACKAGE', value: '1' }
        { name: 'SCM_DO_BUILD_DURING_DEPLOYMENT', value: 'false' }
        { name: 'AZURE_CLIENT_ID', value: managedIdentityClientId }
        { name: 'PORTAL_ORIGIN', value: portalOrigin }
        // After a custom domain is added, the azurewebsites.net name redirects to it.
        { name: 'PORTAL_ALIAS_HOSTS', value: originHost == defaultHost ? '' : defaultHost }
        { name: 'OIDC_ISSUER', value: identityServerIssuer }
        { name: 'OIDC_CLIENT_ID', value: oidcClientId }
        { name: 'YAKSHAVER_EMBED_KEY', value: yakShaverEmbedKey }
        { name: 'DASHBOARD_STORAGE_ACCOUNT', value: dashboardStorageAccountName }
        { name: 'DASHBOARD_CONTAINER', value: dashboardContainer }
        { name: 'DATA_CONTAINER', value: dataContainer }
        { name: 'PORTAL_SESSION_KEY', value: '@Microsoft.KeyVault(SecretUri=${keyVaultUrl}secrets/portal-session-key)' }
      ]
    }
  }
}

// The portal writes one JSON line per sign-in and dashboard view to stdout (portal/src/app.js).
resource diagnostics 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  name: 'to-log-analytics'
  scope: app
  properties: {
    workspaceId: logAnalyticsWorkspaceId
    logs: [
      { category: 'AppServiceConsoleLogs', enabled: true }
      { category: 'AppServiceHTTPLogs', enabled: true }
    ]
  }
}

output name string = app.name
output defaultHost string = app.properties.defaultHostName
output host string = originHost
output customDomainVerificationId string = app.properties.customDomainVerificationId
