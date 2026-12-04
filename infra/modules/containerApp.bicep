@description('Project name prefix')
param project string

@description('Environment name')
param environment string

@description('Azure region')
param location string

@description('User-assigned managed identity ID')
param managedIdentityId string

@description('User-assigned managed identity client ID')
param managedIdentityClientId string

@description('User-assigned managed identity principal ID (granted rights to start this job)')
param managedIdentityPrincipalId string

@description('Key Vault URL')
param keyVaultUrl string

@description('ACR login server, e.g. acrwalrusstaging.azurecr.io')
param acrLoginServer string

@description('Container image tag')
param imageTag string

@description('Claude model to use')
param claudeModel string

@description('Main storage account name (survey-inbox / survey-results)')
param storageAccountName string

@description('Dashboard storage account name (holds the private reports container)')
param dashboardStorageAccountName string

@description('Private container the dashboards are uploaded to')
param dashboardContainer string

@description('Private container each week\'s structured data + walrus.db are stored in')
param dataContainer string

@description('Private container the raw survey exports are kept in (job only)')
param rawContainer string

@description('Walrus portal host the dashboard links point at, e.g. app-walrus-portal-staging.azurewebsites.net')
param dashboardBaseUrl string

@description('ElevenLabs voice ID for the recap walkthrough (empty ⇒ recorder default)')
param walkthroughVoiceId string = ''

@description('Record the narrated recap video (processor also needs the ElevenLabs key)')
param recapEnabled bool = false

@description('Cost category tag')
param costCategoryTag object

var environmentName = 'ce-${project}-${environment}'
var jobName = 'job-${project}-${environment}'
var containerImage = '${acrLoginServer}/walrus-processor:${imageTag}'

resource containerAppEnvironment 'Microsoft.App/managedEnvironments@2023-11-02-preview' = {
  name: environmentName
  location: location
  properties: {
    // No log destination on purpose: shipping the job's console output to Log
    // Analytics cost ~$30/day during dev (Claude Code streams its whole
    // transcript to stdout). Use `az containerapp job logs show --follow`
    // for live debugging; results/artifacts land in blob storage.
    appLogsConfiguration: {
      destination: null
    }
  }
  tags: costCategoryTag
}

resource containerAppJob 'Microsoft.App/jobs@2023-11-02-preview' = {
  name: jobName
  location: location
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${managedIdentityId}': {}
    }
  }
  properties: {
    environmentId: containerAppEnvironment.id
    configuration: {
      triggerType: 'Manual'
      // Must exceed processor.js PHASE1_TIMEOUT_MS + PHASE2_TIMEOUT_MS +
      // HISTORY_TIMEOUT_MS (45+25+15 min) with room to write the result, so a
      // phase-1 hang still leaves time for the dashboard phase, the history step
      // and the email before the replica is SIGTERM'd. The Logic App waits up to
      // 140 min. Normal runs finish in ~15min (rendering is script-driven).
      replicaTimeout: 6000
      replicaRetryLimit: 0
      manualTriggerConfig: {
        parallelism: 1
        replicaCompletionCount: 1
      }
      // Pull from ACR using the user-assigned managed identity (no secret)
      registries: [
        {
          server: acrLoginServer
          identity: managedIdentityId
        }
      ]
    }
    template: {
      containers: [
        {
          name: 'walrus-processor'
          image: containerImage
          resources: {
            cpu: json('2.0')
            memory: '4Gi'
          }
          env: [
            {
              name: 'AZURE_CLIENT_ID'
              value: managedIdentityClientId
            }
            {
              name: 'KEY_VAULT_URL'
              value: keyVaultUrl
            }
            {
              name: 'CLAUDE_MODEL'
              value: claudeModel
            }
            {
              name: 'STORAGE_ACCOUNT'
              value: storageAccountName
            }
            {
              name: 'DASHBOARD_STORAGE_ACCOUNT'
              value: dashboardStorageAccountName
            }
            {
              name: 'DASHBOARD_CONTAINER'
              value: dashboardContainer
            }
            {
              name: 'DASHBOARD_BASE_URL'
              value: dashboardBaseUrl
            }
            // Cross-survey history (processor.js stores each week, then rebuilds walrus.db)
            {
              name: 'DATA_CONTAINER'
              value: dataContainer
            }
            {
              name: 'RAW_CONTAINER'
              value: rawContainer
            }
            // Recap walkthrough voice (record-walkthrough skill). The ElevenLabs
            // key itself comes from Key Vault (secret elevenlabs-api-key); these
            // are non-secret config. Empty voice ⇒ recorder falls back to a default.
            {
              name: 'WALRUS_RECAP_ENABLED'
              value: string(recapEnabled)
            }
            {
              name: 'LOGBOOK_TTS_PROVIDER'
              value: 'elevenlabs'
            }
            {
              name: 'LOGBOOK_VOICE'
              value: walkthroughVoiceId
            }
          ]
        }
      ]
    }
  }
  tags: costCategoryTag
}

// Let the managed identity start this job and read its executions (the Logic App
// runs as this same identity).
var contributorRoleId = 'b24988ac-6180-42a0-ab88-20f7382dd24c'
resource jobStartRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(containerAppJob.id, managedIdentityPrincipalId, contributorRoleId)
  scope: containerAppJob
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', contributorRoleId)
    principalId: managedIdentityPrincipalId
    principalType: 'ServicePrincipal'
  }
}

output environmentId string = containerAppEnvironment.id
output jobName string = containerAppJob.name
output jobId string = containerAppJob.id
