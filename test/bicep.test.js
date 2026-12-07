const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const infra = path.join(__dirname, '..', 'infra');
const hasAz = spawnSync('az', ['version'], { stdio: 'ignore' }).status === 0;

test('test_recap_enabled_is_a_deployable_param', { skip: !hasAz && 'az CLI not installed' }, () => {
  const params = fs.readFileSync(path.join(infra, 'prod.bicepparam'), 'utf8')
    .replace("param resultEmailTo = []", "param resultEmailTo = [ 'a@example.com' ]")
    .replace("param alertEmailTo = []", "param alertEmailTo = [ 'a@example.com' ]")
    .replace('param recapEnabled = false', 'param recapEnabled = true');
  const tmp = path.join(infra, '_recap-check.bicepparam');
  fs.writeFileSync(tmp, params);
  try {
    const out = spawnSync('az', ['bicep', 'build-params', '--file', tmp, '--stdout'], { encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr);
    const compiled = JSON.parse(out.stdout);
    assert.equal(JSON.parse(compiled.parametersJson).parameters.recapEnabled.value, true);
    const job = Object.values(JSON.parse(compiled.templateJson).resources)
      .find((r) => r.name && String(r.name).includes('provision-container-app'));
    assert.ok(job.properties.parameters.recapEnabled, 'recapEnabled must reach the containerApp module');
  } finally {
    fs.rmSync(tmp, { force: true });
  }
});

test('test_dashboards_are_private_and_linked_through_the_portal', { skip: !hasAz && 'az CLI not installed' }, () => {
  const out = spawnSync('az', ['bicep', 'build', '--file', path.join(infra, 'main.bicep'), '--stdout'], { encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  const resources = Object.values(JSON.parse(out.stdout).resources);
  // exact deployment-name prefix: 'provision-portal' must not match 'provision-portal-identity'
  const module = (prefix) => resources.find((r) => r.name && String(r.name).includes(`'${prefix}-{0}'`));

  const storage = Object.values(module('provision-dashboard-storage').properties.template.resources);
  const account = storage.find((r) => r.type === 'Microsoft.Storage/storageAccounts');
  assert.equal(account.properties.allowBlobPublicAccess, false);
  const reports = storage.find((r) => r.type === 'Microsoft.Storage/storageAccounts/blobServices/containers');
  assert.equal(reports.properties.publicAccess, 'None');

  const job = module('provision-container-app').properties.parameters;
  assert.match(job.dashboardBaseUrl.value, /portal/, 'the job must link dashboards to the portal host');
  assert.match(job.dashboardContainer.value, /reportsContainer/);

  const portal = module('provision-portal');
  assert.ok(portal, 'the portal module must be deployed');
  const app = Object.values(portal.properties.template.resources).find((r) => r.type === 'Microsoft.Web/sites');
  const settings = Object.fromEntries(app.properties.siteConfig.appSettings.map((s) => [s.name, s.value]));
  assert.match(settings.PORTAL_SESSION_KEY, /Microsoft\.KeyVault/);
  assert.equal(app.properties.httpsOnly, true);
});

// ---- cross-survey history: raw/data containers and the portal's own identity ----

const BLOB_READER = '2a2b9908-6ea1-4ae2-8e65-a410df84e7d1';
const BLOB_CONTRIBUTOR = 'ba92f5b4-2d11-453d-a403-e96b0029c9fe';
const KV_SECRETS_USER = '4633458b-17de-408a-b874-0445c86b69e6';

let compiledMain;
function mainTemplate() {
  if (!compiledMain) {
    const out = spawnSync('az', ['bicep', 'build', '--file', path.join(infra, 'main.bicep'), '--stdout'], { encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr);
    compiledMain = JSON.parse(out.stdout);
  }
  return compiledMain;
}
const deployments = () => Object.entries(mainTemplate().resources);
const moduleNamed = (prefix) => deployments().find(([, r]) => r.name && String(r.name).includes(`'${prefix}-{0}'`));
const inner = (prefix) => Object.values(moduleNamed(prefix)[1].properties.template.resources);
const envOf = (resources) => {
  const job = resources.find((r) => r.type === 'Microsoft.App/jobs');
  return Object.fromEntries(job.properties.template.containers[0].env.map((e) => [e.name, e.value]));
};
const skipNoAz = { skip: !hasAz && 'az CLI not installed' };
// "[format('{0}/{1}/{2}', variables('name'), 'default', 'data')]" -> "data"
const LAST_QUOTED = new RegExp("'(\\w+)'\\)\\]$");
const lastQuoted = (s) => (String(s).match(LAST_QUOTED) || [])[1];

test('dashboard storage has raw and data containers, both private', skipNoAz, () => {
  const containers = inner('provision-dashboard-storage')
    .filter((r) => r.type === 'Microsoft.Storage/storageAccounts/blobServices/containers');
  const byName = Object.fromEntries(containers.map((c) => [lastQuoted(c.name), c]));
  for (const name of ['reports', 'raw', 'data']) {
    assert.ok(byName[name], `${name} container missing`);
    assert.equal(byName[name].properties.publicAccess, 'None', `${name} must be private`);
  }
});

test('portal uses its own identity with Blob Data Reader on reports and data only', skipNoAz, () => {
  const [portalIdKey, portalId] = moduleNamed('provision-portal-identity');
  assert.ok(portalId, 'a second managed identity for the portal');
  assert.match(portalId.properties.parameters.name.value, /portal/);

  // the App Service runs as that identity, not the job's
  const portal = moduleNamed('provision-portal')[1].properties.parameters;
  assert.match(portal.managedIdentityId.value, new RegExp(`reference\\('${portalIdKey}'\\)`));
  assert.match(portal.managedIdentityClientId.value, new RegExp(`reference\\('${portalIdKey}'\\)`));

  // Reader role assignments: exactly reports + data containers, for the portal principal
  const storageParams = moduleNamed('provision-dashboard-storage')[1].properties.parameters;
  assert.match(storageParams.portalPrincipalId.value, new RegExp(`reference\\('${portalIdKey}'\\)`));
  const roles = inner('provision-dashboard-storage').filter((r) => r.type === 'Microsoft.Authorization/roleAssignments');
  const readers = roles.filter((r) => JSON.stringify(r).includes('blobDataReaderRoleId'));
  assert.deepEqual(readers.map((r) => lastQuoted(r.scope)).sort(), ['data', 'reports']);
  for (const r of readers) assert.equal(r.properties.principalId, "[parameters('portalPrincipalId')]");
  const vars = moduleNamed('provision-dashboard-storage')[1].properties.template.variables;
  assert.equal(vars.blobDataReaderRoleId, BLOB_READER);
  // the portal principal gets no other storage role (so never raw)
  assert.equal(roles.filter((r) => r.properties.principalId.includes('portalPrincipalId')).length, 2);
  // the job identity keeps Contributor on the account
  assert.equal(vars.blobDataContributorRoleId, BLOB_CONTRIBUTOR);
  assert.ok(roles.some((r) => r.properties.principalId === "[parameters('managedIdentityPrincipalId')]"));

  // and can read the session-key secret
  const kvRoles = deployments().filter(([, r]) => String(r.name).includes('provision-keyvault-role'));
  assert.ok(kvRoles.some(([, r]) => new RegExp(`reference\\('${portalIdKey}'\\)`).test(r.properties.parameters.principalId.value)),
    'portal identity needs Key Vault Secrets User');
  const kvTemplate = kvRoles[0][1].properties.template;
  assert.equal(kvTemplate.variables.keyVaultSecretsUserRoleId, KV_SECRETS_USER);
});

test('container app job gets DATA_CONTAINER and RAW_CONTAINER', skipNoAz, () => {
  const env = envOf(inner('provision-container-app'));
  const params = moduleNamed('provision-container-app')[1].properties.parameters;
  assert.equal(env.DATA_CONTAINER, "[parameters('dataContainer')]");
  assert.equal(env.RAW_CONTAINER, "[parameters('rawContainer')]");
  assert.match(params.dataContainer.value, /dataContainer/);
  assert.match(params.rawContainer.value, /rawContainer/);
});

test('portal gets DATA_CONTAINER', skipNoAz, () => {
  const app = inner('provision-portal').find((r) => r.type === 'Microsoft.Web/sites');
  const settings = Object.fromEntries(app.properties.siteConfig.appSettings.map((s) => [s.name, s.value]));
  assert.equal(settings.DATA_CONTAINER, "[parameters('dataContainer')]");
  assert.match(moduleNamed('provision-portal')[1].properties.parameters.dataContainer.value, /dataContainer/);
  // Brady's monitoring stays wired to the portal
  assert.ok(inner('provision-portal').some((r) => r.type === 'Microsoft.Insights/diagnosticSettings'));
});

test('the job replica outlives phase 1 + phase 2 + the history step with slack', skipNoAz, () => {
  const job = inner('provision-container-app').find((r) => r.type === 'Microsoft.App/jobs');
  // processor.js budgets: PHASE1 45 min, PHASE2 25 min, HISTORY 15 min; +10 min for Key
  // Vault, the download and writing the result, so the email still goes on the worst run
  const lib = require('../processor-lib');
  const needed = (45 + 25 + 10) * 60 + lib.HISTORY_TIMEOUT_MS / 1000;
  assert.ok(job.properties.configuration.replicaTimeout >= needed,
    `replicaTimeout ${job.properties.configuration.replicaTimeout}s < ${needed}s`);
});

test('the portal check restarts the app once when the new identity\'s roles have not reached it yet', () => {
  const deploy = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'azure-deploy.yml'), 'utf8');
  const check = deploy.slice(deploy.indexOf('name: Check Walrus portal'));
  // App Service resolves Key Vault references at start-up: a role granted moments earlier
  // reaches the app only after a restart.
  assert.match(check, /az webapp restart --resource-group "\$AZURE_RESOURCE_GROUP" --name "\$PORTAL_APP"/);
  assert.ok(check.indexOf('az webapp restart') < check.indexOf('::error::'), 'restart before giving up');
});

test('test_only_the_logic_app_holds_the_mail_identity', { skip: !hasAz && 'az CLI not installed' }, () => {
  const out = spawnSync('az', ['bicep', 'build', '--file', path.join(infra, 'main.bicep'), '--stdout'], { encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  const text = out.stdout;
  const resources = Object.values(JSON.parse(text).resources);
  const module = (prefix) => resources.find((r) => r.name && String(r.name).includes(`'${prefix}-{0}'`));

  assert.ok(module('provision-mail-identity'), 'the Logic App needs its own mail identity');
  assert.match(JSON.stringify(module('provision-logic-app').properties.parameters.mailIdentityId), /reference\('mailIdentity'\)/);
  for (const other of ['provision-container-app', 'provision-portal']) {
    assert.doesNotMatch(JSON.stringify(module(other)), /'mailIdentity'/, `${other} must not get the mail identity`);
  }
  assert.doesNotMatch(text, /office365/, 'no Outlook connection: it sends as the person who authorised it');
});
