// Turns on TLS (SNI) for a custom hostname of the Walrus portal that is bound for the first time.
//
// A module of its own because a hostname binding must exist before App Service can issue its
// managed certificate, and ARM cannot change one resource twice in one template. portal.bicep
// adds the binding without TLS, then the certificate, then this binding with TLS.

@description('The portal web app name')
param appName string

@description('The custom hostname, e.g. sswwalrus.com')
param hostName string

@description('Thumbprint of the managed certificate for hostName')
param thumbprint string

resource app 'Microsoft.Web/sites@2023-12-01' existing = {
  name: appName
}

resource binding 'Microsoft.Web/sites/hostNameBindings@2023-12-01' = {
  parent: app
  name: hostName
  properties: {
    siteName: appName
    hostNameType: 'Verified'
    sslState: 'SniEnabled'
    thumbprint: thumbprint
  }
}
