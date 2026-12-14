// Two workflows:
// - logic-{project}-{env}-run processes one week, given its date: the export from the
//   SharePoint folder -> survey-inbox blob -> start the Container App Job -> wait -> read
//   survey-results/{run}.json -> (only when asked) email + survey-results/processed/{file}.json.
//   When the survey carries the standing blocked question, each blocker gets an email
//   listing who they block (Cc the Bench Masters).
//   Email goes through Microsoft Graph sendMail from a shared mailbox, as the mail identity.
//   Definition: ../logicapp/workflow.json. The re-run GitHub Action calls it for past weeks.
// - logic-{project}-{env} is the Monday 8am AEST schedule: it works out last Friday and
//   calls the run workflow with email on. Definition: ../logicapp/weekly.json.
// Everything environment-specific is passed in as workflow parameters.

@description('Project name prefix')
param project string

@description('Environment name')
param environment string

@description('Azure region')
param location string

@description('User-assigned managed identity resource ID (starts the job, reads/writes blobs)')
param managedIdentityId string

@description('User-assigned identity resource ID that sends the email. Only the Logic App holds it: the job runs agents, so its identity must not be able to send mail.')
param mailIdentityId string

@description('Mailbox the email is sent from, e.g. walrus@ssw.com.au. The mail identity needs Graph Mail.Send, scoped to this mailbox (docs/logic-app-setup.md).')
param senderMailbox string

@description('Main storage account name (survey-inbox / survey-results)')
param storageAccountName string

@description('Container App Job name')
param jobName string

@description('SharePoint site URL holding the survey folder')
param sharePointSiteUrl string

@description('Folder the Forms export is dropped into, e.g. /Shared Documents/General')
param sharePointFolderPath string

@description('Result email recipients')
param resultEmailTo array

@description('Failure / no-survey alert recipients')
param alertEmailTo array

@description('Result email Bcc recipients (empty in dev mode)')
param resultEmailBcc array

@description('Who gets the blocker email for the standing question\'s own "Yes" (Adam: the form is in his voice)')
param blockersOwnerTo array

@description('Bench Masters: Cc on every blocker email, and To on the "no known blocker" one')
param blockersCc array

@description('Non-empty (dev mode): every blocker email goes only here, with no Cc')
param blockersRedirectTo array

@description('Run on the Monday schedule (false keeps the schedule disabled, e.g. staging). The run workflow stays enabled so a week can be run by hand.')
param scheduleEnabled bool

@description('Cost category tag')
param costCategoryTag object

var sharePointConnectionName = 'conn-sharepoint-${project}-${environment}'

// Graph sendMail takes recipients as objects, not addresses.
var resultRecipients = [for address in resultEmailTo: { emailAddress: { address: address } }]
var alertRecipients = [for address in alertEmailTo: { emailAddress: { address: address } }]
var resultBccRecipients = [for address in resultEmailBcc: { emailAddress: { address: address } }]
var blockersOwnerRecipients = [for address in blockersOwnerTo: { emailAddress: { address: address } }]
var blockersCcRecipients = [for address in blockersCc: { emailAddress: { address: address } }]
var blockersRedirectRecipients = [for address in blockersRedirectTo: { emailAddress: { address: address } }]

resource runWorkflow 'Microsoft.Logic/workflows@2019-05-01' = {
  name: 'logic-${project}-${environment}-run'
  location: location
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${managedIdentityId}': {}
      '${mailIdentityId}': {}
    }
  }
  properties: {
    state: 'Enabled'
    definition: loadJsonContent('../logicapp/workflow.json')
    parameters: {
      '$connections': {
        value: {
          sharepointonline: {
            connectionId: resourceId('Microsoft.Web/connections', sharePointConnectionName)
            connectionName: sharePointConnectionName
            id: subscriptionResourceId('Microsoft.Web/locations/managedApis', location, 'sharepointonline')
          }
        }
      }
      identityId: { value: managedIdentityId }
      mailIdentityId: { value: mailIdentityId }
      senderMailbox: { value: senderMailbox }
      subscriptionId: { value: subscription().subscriptionId }
      resourceGroup: { value: resourceGroup().name }
      jobName: { value: jobName }
      storageAccount: { value: storageAccountName }
      siteUrl: { value: sharePointSiteUrl }
      folderPath: { value: sharePointFolderPath }
      resultTo: { value: resultRecipients }
      alertTo: { value: alertRecipients }
      resultBcc: { value: resultBccRecipients }
      blockersOwnerTo: { value: blockersOwnerRecipients }
      blockersCc: { value: blockersCcRecipients }
      blockersRedirectTo: { value: blockersRedirectRecipients }
    }
  }
  tags: costCategoryTag
}

resource weeklyWorkflow 'Microsoft.Logic/workflows@2019-05-01' = {
  name: 'logic-${project}-${environment}'
  location: location
  properties: {
    state: scheduleEnabled ? 'Enabled' : 'Disabled'
    // A Workflow action's host.workflow.id must be a literal resource ID when ARM validates
    // the definition, so the week run's ID is written into the JSON here, not passed as a parameter.
    definition: json(replace(loadTextContent('../logicapp/weekly.json'), '__RUN_WORKFLOW_ID__', runWorkflow.id))
  }
  tags: costCategoryTag
}

// Independent of the workflow's own email: if the run itself fails (including the
// alert email failing to send), Azure Monitor emails the alert list. Metric
// alerts bill per rule with no data ingestion — this is not Log Analytics.
resource actionGroup 'Microsoft.Insights/actionGroups@2023-01-01' = {
  name: 'ag-${project}-${environment}'
  location: 'global'
  properties: {
    groupShortName: project
    enabled: true
    emailReceivers: [
      for (address, i) in alertEmailTo: {
        name: 'alert-${i}'
        emailAddress: address
        useCommonAlertSchema: true
      }
    ]
  }
  tags: costCategoryTag
}

resource runsFailedAlert 'Microsoft.Insights/metricAlerts@2018-03-01' = [for wf in [
  { suffix: 'runs-failed', id: runWorkflow.id, what: 'A Walrus week run failed' }
  { suffix: 'weekly-failed', id: weeklyWorkflow.id, what: 'The Monday Walrus schedule could not start the week run' }
]: {
  name: 'alert-${project}-${environment}-${wf.suffix}'
  location: 'global'
  properties: {
    description: wf.what
    severity: 2
    enabled: true
    scopes: [
      wf.id
    ]
    evaluationFrequency: 'PT15M'
    windowSize: 'PT1H'
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [
        {
          name: 'RunsFailed'
          criterionType: 'StaticThresholdCriterion'
          metricName: 'RunsFailed'
          operator: 'GreaterThan'
          threshold: 0
          timeAggregation: 'Total'
        }
      ]
    }
    actions: [
      {
        actionGroupId: actionGroup.id
      }
    ]
  }
  tags: costCategoryTag
}]

output name string = weeklyWorkflow.name
output runWorkflowName string = runWorkflow.name
