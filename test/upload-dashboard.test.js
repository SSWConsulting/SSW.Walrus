const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'upload-dashboard.js');
// The portal owns these top-level routes, so a dashboard must never live there.
const RESERVED = ['people', 'rules', 'compare', 'insights', 'wrapped', 'me', 'api', 'auth', 'assets', 'healthz'];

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
