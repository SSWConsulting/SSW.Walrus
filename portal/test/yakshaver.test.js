import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { randomBytes } from 'node:crypto';
import { createHandler } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { seal } from '../src/session.js';

const KEY = randomBytes(32);
const PUB = 'yak_pub_0123456789abcdef';
const base = {
  origin: 'https://walrus.example.com', host: 'walrus.example.com', aliasHosts: new Set(),
  issuer: 'https://identity.example.com', clientId: 'ssw-walrus-portal', redirectUri: 'https://walrus.example.com/auth/callback',
  account: 'sawalrustestweb', container: 'reports', sessionKey: KEY, port: 0,
};
const yakShaver = { scriptUrl: 'https://portal.yakshaver.ai/embed.js', key: PUB, origin: 'https://portal.yakshaver.ai' };
const env = { PORTAL_ORIGIN: 'https://walrus.example.com', DASHBOARD_STORAGE_ACCOUNT: 'sawalrustestweb', PORTAL_SESSION_KEY: KEY.toString('base64') };
const session = `__Host-walrus_session=${seal(KEY, 'session', { sub: 'u1', email: 'jane@ssw.com.au', name: 'Jane', iss: base.issuer }, 3600)}`;

async function withServer(config, fn) {
  const reports = { async *listBlobsFlat() {}, getBlobClient() { return { async getProperties() { throw Object.assign(new Error('x'), { statusCode: 404 }); } }; } };
  const server = createServer(createHandler({ config, auth: {}, reports, logger: { error() {}, warn() {}, info() {} } }));
  await new Promise((r) => server.listen(0, r));
  try {
    return await fn(server.address().port);
  } finally {
    server.close();
  }
}

function call(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ port, path, headers: { host: base.host, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('config turns YakShaver on only with a public key, from an HTTPS script', () => {
  assert.equal(loadConfig(env).yakShaver, null);
  assert.equal(loadConfig({ ...env, YAKSHAVER_EMBED_KEY: '  ' }).yakShaver, null);
  assert.deepEqual(loadConfig({ ...env, YAKSHAVER_EMBED_KEY: PUB }).yakShaver, yakShaver);
  assert.equal(loadConfig({ ...env, YAKSHAVER_EMBED_KEY: PUB, YAKSHAVER_EMBED_URL: 'https://yak.example.com/embed.js' }).yakShaver.origin, 'https://yak.example.com');
  assert.throws(() => loadConfig({ ...env, YAKSHAVER_EMBED_KEY: 'sk_live_secret' }), /yak_pub_/);
  assert.throws(() => loadConfig({ ...env, YAKSHAVER_EMBED_KEY: PUB, YAKSHAVER_EMBED_URL: 'http://yak.example.com/embed.js' }), /HTTPS URL/);
});

test('/auth/me gives a signed-in user the widget config, and nobody else', () => withServer({ ...base, yakShaver }, async (port) => {
  const me = await call(port, '/auth/me', { cookie: session });
  assert.deepEqual(JSON.parse(me.body), { email: 'jane@ssw.com.au', name: 'Jane', yakshaver: { scriptUrl: yakShaver.scriptUrl, key: PUB } });
  const anon = await call(port, '/auth/me');
  assert.equal(anon.status, 401);
  assert.doesNotMatch(anon.body, /yak_pub_/);
}));

test('/auth/me has no widget config when YakShaver is off', () => withServer({ ...base, yakShaver: null }, async (port) => {
  assert.deepEqual(JSON.parse((await call(port, '/auth/me', { cookie: session })).body), { email: 'jane@ssw.com.au', name: 'Jane' });
}));

test('page CSP allows the widget origin for its script and iframe only when it is on', async () => {
  await withServer({ ...base, yakShaver }, async (port) => {
    const csp = (await call(port, '/auth/me', { cookie: session })).headers['content-security-policy'];
    assert.match(csp, /script-src 'self' https:\/\/portal\.yakshaver\.ai;/);
    assert.match(csp, /frame-src 'self' https:\/\/portal\.yakshaver\.ai;/);
    assert.match(csp, /style-src 'self';/, 'embed.js uses adoptedStyleSheets, so no inline style is needed');
  });
  await withServer({ ...base, yakShaver: null }, async (port) => {
    const csp = (await call(port, '/auth/me', { cookie: session })).headers['content-security-policy'];
    assert.doesNotMatch(csp, /yakshaver/);
    assert.match(csp, /script-src 'self';/);
  });
});

test('/yakshaver.js is a public file that holds no key', () => withServer({ ...base, yakShaver }, async (port) => {
  const res = await call(port, '/yakshaver.js');
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /javascript/);
  assert.doesNotMatch(res.body, /yak_pub_/);
  assert.match(res.body, /setAttribute\('data-yak-recording-surface', 'window'\)/);
}));

test('the widget records in its own window and rejoins it after a page load', async () => {
  const js = await readFile(new URL('../public/yakshaver.js', import.meta.url), 'utf8');
  assert.match(js, /data-yak-recording-surface', 'window'/);
  assert.match(js, /setContextCallbacks\(\{\s+start: context,\s+\/\/[^\n]*\n\s+resume: function/);
  assert.match(js, /attachContext\(context\(\)/);
});

test('the widget context names the place, never the person', async () => {
  const js = await readFile(new URL('../public/yakshaver.js', import.meta.url), 'utf8');
  const body = js.slice(js.indexOf('function context()'), js.indexOf('var embed'));
  assert.ok(body.length > 100, 'context() found');
  assert.doesNotMatch(body, /email|\bname\b|me\./i);
});

test('the portal and the dashboard load the widget only from /auth/me', async () => {
  const walrus = await readFile(new URL('../public/walrus.js', import.meta.url), 'utf8');
  const template = await readFile(new URL('../../templates/survey-dashboard.html', import.meta.url), 'utf8');
  for (const src of [walrus, template]) {
    assert.match(src, /me\.yakshaver\.scriptUrl/);
    assert.match(src, /'\/yakshaver\.js'/);
    assert.doesNotMatch(src, /yak_pub_|data-yak-key/);
  }
});
