const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'upload-dashboard.js');
// The portal owns these top-level routes, so a dashboard must never live there.
const RESERVED = ['people', 'rules', 'compare', 'insights', 'wrapped', 'api', 'auth', 'assets', 'healthz'];

function dashboardDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'walrus-upload-'));
  fs.writeFileSync(path.join(dir, 'index.html'), '<title>T</title>');
  return dir;
}

function upload(survey, dir, env) {
  return spawnSync(process.execPath, [SCRIPT, '--survey', survey, '--dir', dir], {
    encoding: 'utf8',
    // a fake account on a closed port: if the guard missed, the upload would
    // try to connect instead of refusing up front
    env: { PATH: process.env.PATH, HOME: os.tmpdir(), ...env },
    timeout: 20000,
  });
}

test('RESERVED_SLUGS matches the portal routes', () => {
  const { RESERVED_SLUGS } = require('../upload-dashboard');
  assert.deepEqual([...RESERVED_SLUGS].sort(), [...RESERVED].sort());
});

test('upload refuses a reserved slug', () => {
  const dir = dashboardDir();
  try {
    for (const slug of RESERVED) {
      for (const env of [
        {}, // surge path
        { DASHBOARD_STORAGE_ACCOUNT: 'fakeacct', DASHBOARD_BASE_URL: 'https://walrus.example',
          STORAGE_SUFFIX: 'invalid.localhost:1' }, // Azure path
      ]) {
        const res = upload(slug === 'api' ? 'API' : slug, dir, env);
        assert.notEqual(res.status, 0, `${slug} should fail`);
        assert.match(res.stderr, new RegExp(`"${slug}" is reserved`), res.stderr);
        assert.doesNotMatch(res.stdout + res.stderr, /DEPLOYED_URL|uploaded/);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a slug that only starts with a reserved word is allowed through the guard', () => {
  const { reservedSlugError } = require('../upload-dashboard');
  assert.equal(reservedSlugError('people-first-design'), null);
  assert.equal(reservedSlugError('api-design'), null);
  assert.match(reservedSlugError('insights'), /"insights" is reserved/);
});

test('dashboardTitle is URI-encoded for blob metadata', () => {
  const { dashboardTitle } = require('../upload-dashboard');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'walrus-title-'));
  try {
    const f = path.join(dir, 'index.html');
    fs.writeFileSync(f, '<title>AI CLI tools – Walrus</title>');
    assert.equal(dashboardTitle(f), encodeURIComponent('AI CLI tools – Walrus'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A ContainerClient stand-in: blob name -> { body, metadata }. Honours ifNoneMatch '*'.
function fakeReports(initial = {}) {
  const blobs = new Map(Object.entries(initial));
  return {
    blobs,
    getBlobClient(name) {
      return {
        async getProperties() {
          if (!blobs.has(name)) throw Object.assign(new Error('BlobNotFound'), { statusCode: 404 });
          return { metadata: blobs.get(name).metadata || {} };
        },
      };
    },
    async* listBlobsFlat() {
      for (const [name, blob] of blobs) yield { name, metadata: blob.metadata || {} };
    },
    getBlockBlobClient(name) {
      return {
        async uploadFile(file, opts = {}) {
          if (opts.conditions?.ifNoneMatch === '*' && blobs.has(name)) {
            throw Object.assign(new Error('BlobAlreadyExists'), { statusCode: 409 });
          }
          blobs.set(name, { body: fs.readFileSync(file, 'utf8'), metadata: opts.metadata });
        },
      };
    },
  };
}

function withIndex(fn) {
  const dir = dashboardDir();
  const quietErr = console.error;
  console.error = () => {};
  return Promise.resolve(fn(path.join(dir, 'index.html'))).finally(() => {
    console.error = quietErr;
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

test('slugCandidates: the topic slug, then with the week date, then the week ID', () => {
  const { slugCandidates } = require('../upload-dashboard');
  assert.deepEqual(slugCandidates('ai-cli-tools', '2024-03-08-do-you-use-ai-cli-tools-chewing-the-fat'), [
    'ai-cli-tools', 'ai-cli-tools-2024-03-08', '2024-03-08-do-you-use-ai-cli-tools-chewing-the-fat',
  ]);
  // A sort prefix before the date still gives the date.
  assert.equal(slugCandidates('autonomy', 'zz2024-09-27-autonomy')[1], 'autonomy-2024-09-27');
  // A slug that is already dated is not dated twice.
  assert.deepEqual(slugCandidates('bicep-2024-03-08', '2024-03-08-bicep'), ['bicep-2024-03-08', '2024-03-08-bicep']);
  assert.deepEqual(slugCandidates('bicep', ''), ['bicep']);
});

test('a free folder is claimed with the week ID', () => withIndex(async (index) => {
  const { deployIndex } = require('../upload-dashboard');
  const reports = fakeReports();
  assert.equal(await deployIndex(reports, 'bicep', '2026-11-20-bicep', index), 'bicep');
  assert.deepEqual(reports.blobs.get('bicep/index.html').metadata, { title: 'T', weekid: '2026-11-20-bicep' });
}));

test('the same week deploys to its own folder again', () => withIndex(async (index) => {
  const { deployIndex } = require('../upload-dashboard');
  const reports = fakeReports({ 'bicep/index.html': { body: 'old', metadata: { weekid: '2026-11-20-bicep' } } });
  assert.equal(await deployIndex(reports, 'bicep', '2026-11-20-bicep', index), 'bicep');
  assert.equal(reports.blobs.get('bicep/index.html').body, '<title>T</title>');
}));

test('a re-run keeps the folder its week already has, whatever slug the skill picks', () => withIndex(async (index) => {
  const { deployIndex } = require('../upload-dashboard');
  const reports = fakeReports({
    'sophiebot-v2-powered-by-gpt/index.html': { body: 'first run', metadata: { weekid: '2026-11-20-sophiebot' } },
    'sophiebot-v2-powered-by-gpt/walkthrough.mp4': { body: 'video' },
    'sophiebot-v2-powered-by-gpt-notes/index.html': { body: 'other', metadata: { weekid: '2026-11-27-other' } },
  });
  assert.equal(await deployIndex(reports, 'sophiebot-v2-gpt', '2026-11-20-sophiebot', index), 'sophiebot-v2-powered-by-gpt');
  assert.equal(reports.blobs.get('sophiebot-v2-powered-by-gpt/index.html').body, '<title>T</title>');
  assert.equal(reports.blobs.get('sophiebot-v2-powered-by-gpt/index.html').metadata.weekid, '2026-11-20-sophiebot');
  assert.ok(![...reports.blobs.keys()].some((k) => k.startsWith('sophiebot-v2-gpt/')), 'no second folder');
  assert.equal(reports.blobs.get('sophiebot-v2-powered-by-gpt-notes/index.html').body, 'other');
}));

test('an older week never replaces a newer week on the same topic', () => withIndex(async (index) => {
  const { deployIndex } = require('../upload-dashboard');
  const reports = fakeReports({ 'bicep/index.html': { body: 'new', metadata: { weekid: '2026-11-20-bicep' } } });
  assert.equal(await deployIndex(reports, 'bicep', '2024-03-08-bicep', index), 'bicep-2024-03-08');
  assert.equal(reports.blobs.get('bicep/index.html').body, 'new');
  assert.equal(reports.blobs.get('bicep-2024-03-08/index.html').metadata.weekid, '2024-03-08-bicep');
}));

test('a dashboard with no week ID counts as another week', () => withIndex(async (index) => {
  const { deployIndex } = require('../upload-dashboard');
  const reports = fakeReports({ 'bicep/index.html': { body: 'legacy', metadata: { title: 'x' } } });
  assert.equal(await deployIndex(reports, 'bicep', '2024-03-08-bicep', index), 'bicep-2024-03-08');
  assert.equal(reports.blobs.get('bicep/index.html').body, 'legacy');
}));

test('a dashboard from before week IDs is replaced by its own week, matched on the date in its title', () => withIndex(async (index) => {
  const { deployIndex } = require('../upload-dashboard');
  const legacy = (title) => fakeReports({ 'bicep/index.html': { body: 'legacy', metadata: { title: encodeURIComponent(title) } } });
  const same = legacy('Bicep - Survey Dashboard (09/10/2026)');
  assert.equal(await deployIndex(same, 'bicep', '2026-10-09-bicep', index), 'bicep');
  assert.equal(same.blobs.get('bicep/index.html').metadata.weekid, '2026-10-09-bicep');

  for (const title of ['Bicep - Survey Dashboard (16/10/2026)', 'Bicep - Survey Dashboard ()', 'Since (09/10/2026) we use Bicep']) {
    const other = legacy(title);
    assert.equal(await deployIndex(other, 'bicep', '2026-10-09-bicep', index), 'bicep-2026-10-09', title);
    assert.equal(other.blobs.get('bicep/index.html').body, 'legacy', title);
  }
}));

test('two weeks on one date with one topic fall back to the week ID', () => withIndex(async (index) => {
  const { deployIndex } = require('../upload-dashboard');
  const reports = fakeReports({
    'bicep/index.html': { body: 'a', metadata: { weekid: 'a' } },
    'bicep-2024-03-08/index.html': { body: 'b', metadata: { weekid: '2024-03-08-bicep' } },
  });
  assert.equal(await deployIndex(reports, 'bicep', '2024-03-08-bicep-2', index), '2024-03-08-bicep-2');
}));

test('a folder claimed between the check and the upload is not shared', () => withIndex(async (index) => {
  const { deployIndex } = require('../upload-dashboard');
  const reports = fakeReports();
  const realGet = reports.getBlobClient.bind(reports);
  let raced = false;
  reports.getBlobClient = (name) => {
    const client = realGet(name);
    return {
      async getProperties() {
        const res = client.getProperties();
        if (name === 'bicep/index.html' && !raced) {
          raced = true; // another run claims the folder after this run saw it empty
          res.catch(() => {});
          reports.blobs.set(name, { body: 'other', metadata: { weekid: 'other-week' } });
          throw Object.assign(new Error('BlobNotFound'), { statusCode: 404 });
        }
        return res;
      },
    };
  };
  assert.equal(await deployIndex(reports, 'bicep', '2024-03-08-bicep', index), 'bicep-2024-03-08');
  assert.equal(reports.blobs.get('bicep/index.html').body, 'other');
}));

test('a hand deploy goes to the week its title date matches, and never over another one', () => withIndex(async (index) => {
  const { deployIndex } = require('../upload-dashboard');
  fs.writeFileSync(index, '<title>Bicep - Survey Dashboard (08/03/2024)</title>');
  const title = (date) => encodeURIComponent(`Bicep - Survey Dashboard (${date})`);
  const newer = { body: 'newer', metadata: { weekid: '2026-11-20-bicep', title: title('20/11/2026') } };

  // Free: claimed. Its own week, stamped or from before week IDs: replaced, and the owner is kept.
  const free = fakeReports();
  assert.equal(await deployIndex(free, 'bicep', '', index), 'bicep');
  for (const metadata of [{ weekid: '2024-03-08-bicep' }, { title: title('08/03/2024') }]) {
    const own = fakeReports({ 'bicep/index.html': { body: 'old', metadata } });
    assert.equal(await deployIndex(own, 'bicep', '', index), 'bicep');
    assert.notEqual(own.blobs.get('bicep/index.html').body, 'old');
    assert.equal(own.blobs.get('bicep/index.html').metadata.weekid, metadata.weekid);
  }

  // Another week's: goes to its own dated folder, which may already be there.
  for (const extra of [{}, { 'bicep-2024-03-08/index.html': { body: 'old', metadata: { weekid: '2024-03-08-bicep' } } }]) {
    const taken = fakeReports({ 'bicep/index.html': newer, ...extra });
    assert.equal(await deployIndex(taken, 'bicep', '', index), 'bicep-2024-03-08');
    assert.equal(taken.blobs.get('bicep/index.html').body, 'newer');
  }
}));

test('a hand deploy with no date in its title stops instead of guessing', () => withIndex(async (index) => {
  const { deployIndex } = require('../upload-dashboard');
  for (const metadata of [{ weekid: '2026-11-20-bicep' }, {}]) {
    const reports = fakeReports({ 'bicep/index.html': { body: 'x', metadata } });
    await assert.rejects(deployIndex(reports, 'bicep', '', index), /WALRUS_WEEK_ID/);
    assert.equal(reports.blobs.get('bicep/index.html').body, 'x');
  }
  assert.equal(await deployIndex(fakeReports(), 'bicep', '', index), 'bicep');
}));

test('a hand deploy does not write over a folder that was claimed after it looked', () => withIndex(async (index) => {
  const { deployIndex } = require('../upload-dashboard');
  const reports = fakeReports({ 'bicep/index.html': { body: 'other', metadata: { weekid: 'other-week' } } });
  reports.getBlobClient = () => ({ async getProperties() { throw Object.assign(new Error('BlobNotFound'), { statusCode: 404 }); } });
  await assert.rejects(deployIndex(reports, 'bicep', '', index), { statusCode: 409 });
  assert.equal(reports.blobs.get('bicep/index.html').body, 'other');
}));
