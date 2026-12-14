// The managed API connection the Logic App reads the SharePoint survey folder
// through. It deploys unauthenticated: open it in the portal ONCE and click
// Authorize (docs/logic-app-setup.md). Email does not use a connection: the
// Logic App sends it through Microsoft Graph as its mail identity.

@description('Project name prefix')
param project string

@description('Environment name')
param environment string

@description('Azure region')
param location string

@description('Cost category tag')
param costCategoryTag object

resource sharePoint 'Microsoft.Web/connections@2016-06-01' = {
  name: 'conn-sharepoint-${project}-${environment}'
  location: location
  properties: {
    displayName: 'Walrus SharePoint (${environment})'
    api: {
      id: subscriptionResourceId('Microsoft.Web/locations/managedApis', location, 'sharepointonline')
    }
  }
  tags: costCategoryTag
}

output sharePointName string = sharePoint.name
