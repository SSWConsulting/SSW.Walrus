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

@description('Custom hostnames whose managed certificate already exists, e.g. [\'sswwalrus.com\']. Each deploy binds them with TLS in one step. Hosts other than the portalOrigin host redirect to it. Empty = only the azurewebsites.net name.')
param customDomains array = []

@description('Custom hostnames to bind for the first time. Their DNS records must exist before the deploy (docs/how-it-works.md). After the first deploy that binds a host, move it to customDomains.')
param newCustomDomains array = []

var appName = 'app-${project}-portal-${environment}'
var defaultHost = '${appName}.azurewebsites.net'
var originHost = replace(portalOrigin, 'https://', '')
// Every other host that reaches the app redirects to the origin, so the sign-in cookie has one home.
var firstBindDomains = filter(newCustomDomains, h => !contains(customDomains, h))
var aliasHosts = filter(concat([defaultHost], customDomains, firstBindDomains), h => toLower(h) != toLower(originHost))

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
        { name: 'PORTAL_ALIAS_HOSTS', value: join(aliasHosts, ',') }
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

// A host that already has its managed certificate: adopt the certificate by name (the same name
// the first bind gives it), then bind with TLS. The binding is never turned off, so HTTPS stays up
// during a deploy. One at a time, because App Service rejects parallel changes to one site's bindings.
@batchSize(1)
resource certificates 'Microsoft.Web/certificates@2023-12-01' = [for host in customDomains: {
  name: '${host}-${appName}'
  location: location
  tags: costCategoryTag
  properties: {
    serverFarmId: plan.id
    canonicalName: host
  }
}]

@batchSize(1)
resource sniBindings 'Microsoft.Web/sites/hostNameBindings@2023-12-01' = [for (host, i) in customDomains: {
  parent: app
  name: host
  properties: {
    siteName: app.name
    hostNameType: 'Verified'
    sslState: 'SniEnabled'
    thumbprint: certificates[i].properties.thumbprint
  }
}]

// A new host: App Service issues a managed certificate only for a hostname that is already bound,
// so bind it without TLS, issue the certificate, then turn on TLS (portalSniBinding.bicep).
@batchSize(1)
resource firstBindings 'Microsoft.Web/sites/hostNameBindings@2023-12-01' = [for host in firstBindDomains: {
  parent: app
  name: host
  properties: {
    siteName: app.name
    hostNameType: 'Verified'
    sslState: 'Disabled'
  }
  dependsOn: [
    sniBindings
  ]
}]

@batchSize(1)
resource firstCertificates 'Microsoft.Web/certificates@2023-12-01' = [for (host, i) in firstBindDomains: {
  name: '${host}-${appName}'
  location: location
  tags: costCategoryTag
  properties: {
    serverFarmId: plan.id
    canonicalName: host
  }
  dependsOn: [
    firstBindings[i]
  ]
}]

@batchSize(1)
module firstSniBindings 'portalSniBinding.bicep' = [for (host, i) in firstBindDomains: {
  name: 'portal-sni-${uniqueString(appName, host)}'
  params: {
    appName: app.name
    hostName: host
    thumbprint: firstCertificates[i].properties.thumbprint
  }
}]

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
// The values for the DNS records a custom domain needs (docs/how-it-works.md).
output customDomainVerificationId string = app.properties.customDomainVerificationId
