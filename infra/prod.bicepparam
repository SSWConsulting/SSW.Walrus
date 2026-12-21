using './main.bicep'

param project = 'walrus'
param environment = 'prod'
param location = 'australiaeast'
param imageTag = 'latest'
param claudeModel = 'claude-opus-5-5'
param costCategoryTag = { 'cost-category': 'value' }
// Recap video: flip to true once SSW has an ElevenLabs key (docs/logic-app-setup.md)
param recapEnabled = false
param scheduleEnabled = true
param sharePointSiteUrl = 'https://sswcom.sharepoint.com/sites/SSWFreeLunch'
param sharePointFolderPath = '/Shared Documents/General'
// Just Eddie for now; the report moves to SSWAll later.
param resultEmailTo = [ 'BradyStroud@ssw.com.au', 'eddiekranz@ssw.com.au' ]
param alertEmailTo = [ 'BradyStroud@ssw.com.au', 'eddiekranz@ssw.com.au' ]
// Used only when the deploy runs with emailMode=prod (repo variable WALRUS_EMAIL_MODE)
param allStaffEmailBcc = [ 'SSWAll@ssw.com.au' ]
// Blocker emails: one to each blocker, Cc the Bench Masters. Only with emailMode=prod;
// in dev mode they all go to resultEmailTo.
param blockersOwnerEmailTo = [ 'AdamCogan@ssw.com.au' ]
param blockersEmailCc = [ 'SSWBenchMasters@ssw.com.au' ]
// YakShaver Anywhere "Report a bug" widget (docs/how-it-works.md). Public key, from the YakShaver
// portal's widget for this repo. Empty = widget off.
param portalYakShaverEmbedKey = 'yak_pub_dee2c4a259620bb033b43e46948daea4'
// Custom domain (docs/how-it-works.md). sswwalrus.com already has its managed certificate.
// After the first deploy that binds www.sswwalrus.com, move it to portalCustomDomains.
param portalOrigin = 'https://sswwalrus.com'
param portalCustomDomains = [ 'sswwalrus.com' ]
param portalNewCustomDomains = [ 'www.sswwalrus.com' ]
