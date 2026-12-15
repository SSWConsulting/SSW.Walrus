// SSW.Walrus - Main Infrastructure Orchestration
// Survey analysis pipeline: Logic App (Mon 8am) -> SharePoint file -> blob -> Container App Job
// (Claude) -> private `reports` dashboard + result blob -> Logic App emails the result.
// The Walrus portal (App Service) signs SSW staff in with SSW IdentityServer and serves the dashboards.
//
// Deploy: az deployment group create -g <rg> --template-file main.bicep --parameters staging.bicepparam
//         (prod.bicepparam for the SSW-owned production stack)

targetScope = 'resourceGroup'

type CostCategoryTag = {
  'cost-category': 'dev/test' | 'value' | 'core'
}

@description('Project name')
param project string = 'walrus'

@description('Environment name')
@allowed([
  'staging'
  'prod'
])
param environment string

@description('Azure region')
param location string = 'australiaeast'

@description('Container image tag')
param imageTag string = 'latest'

@description('Claude model to use')
param claudeModel string = 'claude-opus-5-5'

@description('ElevenLabs voice ID for the recap walkthrough (record-walkthrough skill)')
param walkthroughVoiceId string = 'x9d3o60RLzlwegAit1SJ'

@description('Record the narrated recap video (also needs the elevenlabs-api-key secret). Parked until SSW has a key.')
param recapEnabled bool = false

@description('SharePoint site URL holding the survey folder')
param sharePointSiteUrl string = 'https://sswcom.sharepoint.com/sites/SSWFreeLunch'

@description('Folder the Forms export is dropped into each week (read only; never written)')
param sharePointFolderPath string = '/Shared Documents/General'

@description('Weekly result email recipients')
@minLength(1)
param resultEmailTo array

@description('Failure / empty-Monday alert recipients')
@minLength(1)
param alertEmailTo array

@description('dev = the result goes only to resultEmailTo. prod = it also goes Bcc to allStaffEmailBcc.')
@allowed([ 'dev', 'prod' ])
param emailMode string = 'dev'

@description('Who gets the result email in prod mode, as Bcc so a reply-all stays small')
param allStaffEmailBcc array = []

@description('Who gets the blocker email for the standing question\'s own "Yes" (the person the form is written as)')
param blockersOwnerEmailTo array = []

@description('Bench Masters: Cc on every blocker email, and To on the "no known blocker" one')
param blockersEmailCc array = []

@description('Run the Logic App on its Monday schedule (false = workflow disabled)')
param scheduleEnabled bool

@description('Deploy the SharePoint/Outlook API connections. Set false after the first deploy if redeploying resets their authorisation.')
param deployConnections bool = true

@description('Walrus portal origin. Empty = the App Service default host. Must match the IdentityServer client redirect URI.')
param portalOrigin string = ''

@description('Custom hostnames for the portal whose managed certificate already exists. Each deploy binds them with TLS. Empty = none.')
param portalCustomDomains array = []

@description('Custom hostnames to bind for the first time, with a new managed certificate. Their DNS records must exist before the deploy. After that deploy, move each host to portalCustomDomains.')
param portalNewCustomDomains array = []

@description('SSW IdentityServer issuer the portal signs in with')
param identityServerIssuer string = 'https://identity.ssw.com.au'

@description('OIDC client ID registered for the portal in SSW IdentityServer')
param portalOidcClientId string = 'ssw-walrus-portal'

@description('YakShaver Anywhere public widget key (yak_pub_...) for the portal and dashboards. Empty = widget off.')
param portalYakShaverEmbedKey string = ''

@description('Cost category tag for billing')
param costCategoryTag CostCategoryTag

@description('Unique suffix for deployment names (safe to re-deploy)')
param suffix string = take(uniqueString(utcNow()), 6)

// 1. Managed Identity
module managedIdentity 'modules/managedIdentity.bicep' = {
  name: 'provision-managed-identity-${suffix}'
  params: {
    project: project
    environment: environment
    location: location
    costCategoryTag: costCategoryTag
  }
}

// 1b. The portal's own identity: read-only (reports + data containers, the session-key secret).
// The job / Logic App identity above keeps write access everywhere.
module portalIdentity 'modules/managedIdentity.bicep' = {
  name: 'provision-portal-identity-${suffix}'
  params: {
    project: project
    environment: environment
    location: location
    costCategoryTag: costCategoryTag
    name: 'id-${project}-portal-${environment}'
  }
}

// 2. Key Vault
module keyVault 'modules/keyVault.bicep' = {
  name: 'provision-keyvault-${suffix}'
  params: {
    project: project
    environment: environment
    location: location
    costCategoryTag: costCategoryTag
  }
}

// 3. Key Vault Role Assignment (identity -> KV Secrets User)
module keyVaultRoleAssignment 'modules/keyVaultRoleAssignment.bicep' = {
  name: 'provision-keyvault-role-${suffix}'
  params: {
    keyVaultName: keyVault.outputs.name
    principalId: managedIdentity.outputs.principalId
  }
}

// 3b. Portal identity -> KV Secrets User (it reads portal-session-key)
module portalKeyVaultRoleAssignment 'modules/keyVaultRoleAssignment.bicep' = {
  name: 'provision-keyvault-role-portal-${suffix}'
  params: {
    keyVaultName: keyVault.outputs.name
    principalId: portalIdentity.outputs.principalId
  }
}

// 4a. Storage (survey-inbox + survey-results blobs; Logic App <-> container bridge)
module storage 'modules/storage.bicep' = {
  name: 'provision-storage-${suffix}'
  params: {
    project: project
    environment: environment
    location: location
    costCategoryTag: costCategoryTag
    managedIdentityPrincipalId: managedIdentity.outputs.principalId
  }
}

// 4b. Dashboard Storage (private reports, raw and data containers; $web keeps only old-link redirects)
module dashboardStorage 'modules/dashboardStorage.bicep' = {
  name: 'provision-dashboard-storage-${suffix}'
  params: {
    project: project
    environment: environment
    location: location
    costCategoryTag: costCategoryTag
    managedIdentityPrincipalId: managedIdentity.outputs.principalId
    portalPrincipalId: portalIdentity.outputs.principalId
  }
}

// 4c. Container Registry (image store; runtime MI pulls via AcrPull)
module containerRegistry 'modules/containerRegistry.bicep' = {
  name: 'provision-acr-${suffix}'
  params: {
    project: project
    environment: environment
    location: location
    costCategoryTag: costCategoryTag
    managedIdentityPrincipalId: managedIdentity.outputs.principalId
  }
}

// (Monitoring removed: Log Analytics ingested the job's entire console output
// at ~$4.30/GB — one dev-loop week cost $193 and tripped the subscription's
// spending cap. The job's real output lands in blob storage; live debugging
// works via `az containerapp job logs show --follow` with no workspace.)

// Logs for the Walrus portal: sign-ins and dashboard views
module monitoring 'modules/monitoring.bicep' = {
  name: 'provision-monitoring-${suffix}'
  params: {
    project: project
    environment: environment
    location: location
    costCategoryTag: costCategoryTag
  }
}

// 5. Walrus portal (SSW sign-in in front of the dashboards)
var effectivePortalOrigin = empty(portalOrigin) ? 'https://app-${project}-portal-${environment}.azurewebsites.net' : portalOrigin
module portal 'modules/portal.bicep' = {
  name: 'provision-portal-${suffix}'
  params: {
    project: project
    environment: environment
    location: location
    costCategoryTag: costCategoryTag
    managedIdentityId: portalIdentity.outputs.id
    managedIdentityClientId: portalIdentity.outputs.clientId
    keyVaultUrl: keyVault.outputs.keyVaultUrl
    dashboardStorageAccountName: dashboardStorage.outputs.name
    dashboardContainer: dashboardStorage.outputs.reportsContainer
    dataContainer: dashboardStorage.outputs.dataContainer
    portalOrigin: effectivePortalOrigin
    customDomains: portalCustomDomains
    newCustomDomains: portalNewCustomDomains
    identityServerIssuer: identityServerIssuer
    oidcClientId: portalOidcClientId
    yakShaverEmbedKey: portalYakShaverEmbedKey
    logAnalyticsWorkspaceId: monitoring.outputs.id
  }
  dependsOn: [
    portalKeyVaultRoleAssignment
  ]
}

// 6. Container App Environment + Job
module containerApp 'modules/containerApp.bicep' = {
  name: 'provision-container-app-${suffix}'
  params: {
    project: project
    environment: environment
    location: location
    managedIdentityId: managedIdentity.outputs.id
    managedIdentityClientId: managedIdentity.outputs.clientId
    managedIdentityPrincipalId: managedIdentity.outputs.principalId
    keyVaultUrl: keyVault.outputs.keyVaultUrl
    acrLoginServer: containerRegistry.outputs.loginServer
    imageTag: imageTag
    claudeModel: claudeModel
    storageAccountName: storage.outputs.name
    dashboardStorageAccountName: dashboardStorage.outputs.name
    dashboardContainer: dashboardStorage.outputs.reportsContainer
    dataContainer: dashboardStorage.outputs.dataContainer
    rawContainer: dashboardStorage.outputs.rawContainer
    dashboardBaseUrl: portal.outputs.host
    walkthroughVoiceId: walkthroughVoiceId
    recapEnabled: recapEnabled
    costCategoryTag: costCategoryTag
  }
  dependsOn: [
    keyVaultRoleAssignment
  ]
}

// 7. SharePoint + Outlook API connections (authorise once in the portal)
module logicAppConnections 'modules/logicAppConnections.bicep' = if (deployConnections) {
  name: 'provision-logic-connections-${suffix}'
  params: {
    project: project
    environment: environment
    location: location
    costCategoryTag: costCategoryTag
  }
}

// 8. Logic Apps: run one week (SharePoint -> blob -> job -> email) + the Mon 8am schedule + failed-run alerts
module logicApp 'modules/logicApp.bicep' = {
  name: 'provision-logic-app-${suffix}'
  params: {
    project: project
    environment: environment
    location: location
    managedIdentityId: managedIdentity.outputs.id
    storageAccountName: storage.outputs.name
    jobName: containerApp.outputs.jobName
    sharePointSiteUrl: sharePointSiteUrl
    sharePointFolderPath: sharePointFolderPath
    resultEmailTo: resultEmailTo
    alertEmailTo: alertEmailTo
    resultEmailBcc: emailMode == 'prod' ? allStaffEmailBcc : []
    // dev mode: every blocker email goes to resultEmailTo only, never to the blockers themselves
    blockersOwnerTo: blockersOwnerEmailTo
    blockersCc: blockersEmailCc
    blockersRedirectTo: emailMode == 'prod' ? [] : resultEmailTo
    scheduleEnabled: scheduleEnabled
    costCategoryTag: costCategoryTag
  }
  dependsOn: [
    logicAppConnections
  ]
}

// Outputs
output managedIdentityClientId string = managedIdentity.outputs.clientId
output portalIdentityClientId string = portalIdentity.outputs.clientId
output keyVaultName string = keyVault.outputs.name
output keyVaultUrl string = keyVault.outputs.keyVaultUrl
output storageAccountName string = storage.outputs.name
output dashboardStorageAccountName string = dashboardStorage.outputs.name
output dashboardStaticWebsiteHost string = dashboardStorage.outputs.staticWebsiteHost
output portalAppName string = portal.outputs.name
output logAnalyticsWorkspaceName string = monitoring.outputs.name
output portalOrigin string = effectivePortalOrigin
output portalDefaultHost string = portal.outputs.defaultHost
output portalCustomDomainVerificationId string = portal.outputs.customDomainVerificationId
output containerAppJobName string = containerApp.outputs.jobName
output logicAppName string = logicApp.outputs.name
output logicAppRunName string = logicApp.outputs.runWorkflowName
output acrLoginServer string = containerRegistry.outputs.loginServer
output acrName string = containerRegistry.outputs.name
