// Log Analytics workspace for the Walrus portal: who signs in and which dashboards they open.
// Only the portal sends logs here. The Container App Job does not (see containerApp.bicep: its
// console output is large and cost about $30/day). Queries: infra/queries/portal-usage.kql.

@description('Project name prefix')
param project string

@description('Environment name')
param environment string

@description('Azure region')
param location string

@description('Cost category tag')
param costCategoryTag object

@description('Days to keep the logs. Up to 31 days is free; longer is a small charge per GB.')
param retentionInDays int = 365

@description('Daily ingestion cap in GB, a guard against a runaway log loop')
param dailyQuotaGb int = 1

resource workspace 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: 'log-${project}-${environment}'
  location: location
  tags: costCategoryTag
  properties: {
    sku: {
      name: 'PerGB2018'
    }
    retentionInDays: retentionInDays
    workspaceCapping: {
      dailyQuotaGb: dailyQuotaGb
    }
  }
}

output id string = workspace.id
output name string = workspace.name
