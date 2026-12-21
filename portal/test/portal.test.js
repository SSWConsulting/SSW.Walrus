import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { Readable } from 'node:stream';
import { gunzipSync } from 'node:zlib';
import { randomBytes } from 'node:crypto';
import { createHandler } from '../src/app.js';
import { blobName, isSswStaff, loadConfig, safeReturnTo } from '../src/config.js';
import { seal } from '../src/session.js';
import { pageRoutes } from '../src/pages/index.js';
import { notBuiltYet } from '../src/pages/stub.js';
import { shell } from '../src/views.js';

const KEY = randomBytes(32);
const config = {
  origin: 'https://walrus.example.com', host: 'walrus.example.com', aliasHosts: new Set(['old.example.net']),
  issuer: 'https://identity.example.com', clientId: 'ssw-walrus-portal', redirectUri: 'https://walrus.example.com/auth/callback',
  account: 'sawalrustestweb', container: 'reports', sessionKey: KEY, port: 0,
};

function fakeReports(files) {
  const blobs = new Map(Object.entries(files).map(([name, f]) => [name, {
    body: Buffer.from(f.body), contentType: f.type, metadata: f.metadata || {}, lastModified: f.date || new Date('2026-11-28T00:00:00Z'),
  }]));
  return {
    async *listBlobsFlat() {
      for (const [name, b] of blobs) yield { name, metadata: b.metadata, properties: { lastModified: b.lastModified } };
    },
    getBlobClient(name) {
      const b = blobs.get(name);
      const missing = () => Object.assign(new Error('BlobNotFound'), { statusCode: 404 });
      return {
        async getProperties() {
          if (!b) throw missing();
          return { contentLength: b.body.length, contentType: b.contentType, etag: '"e1"', lastModified: b.lastModified };
        },
        async download(offset, count) {
          if (!b) throw missing();
          return { readableStreamBody: Readable.from([b.body.subarray(offset, offset + count)]) };
        },
      };
    },
  };
}

function fakeAuth(claims) {
  return {
    async begin() {
      return { url: 'https://identity.example.com/connect/authorize?x=1', transaction: { verifier: 'v', state: 'state-1', nonce: 'n' } };
    },
    async finish(url, transaction) {
      assert.equal(transaction.verifier, 'v');
      return { claims, idToken: 'header.payload.signature' };
    },
    async logoutUrl(idToken) { return `https://identity.example.com/connect/endsession${idToken ? `?id_token_hint=${idToken}` : ''}`; },
  };
}

const staff = { sub: 'u1', email: 'Jane@SSW.com.au', email_verified: true, name: 'Jane' };
const files = {
  'ai-cli-tools/index.html': { body: '<html>dashboard</html>', type: 'text/html; charset=utf-8', metadata: { title: encodeURIComponent('AI CLI tools <b>') } },
  'ai-cli-tools/walkthrough.mp4': { body: '0123456789', type: 'video/mp4' },
};

async function withServer(options, fn) {
  const logger = { error() {}, warn() {}, info(line) { (options.events ||= []).push(JSON.parse(line)); } };
  const server = createServer(createHandler({ config, auth: fakeAuth(staff), reports: fakeReports(files), logger, ...options }));
  await new Promise((r) => server.listen(0, r));
  try {
    return await fn(server.address().port);
  } finally {
    server.close();
  }
}

function call(port, path, { method = 'GET', host = config.host, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ port, path, method, headers: { host, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => { const raw = Buffer.concat(chunks); resolve({ status: res.statusCode, headers: res.headers, body: raw.toString(), raw }); });
    });
    req.on('error', reject);
    req.end();
  });
}

const sessionCookie = (data = { sub: 'u1', email: 'jane@ssw.com.au', name: 'Jane', iss: config.issuer }, purpose = 'session') =>
  `__Host-walrus_session=${seal(KEY, purpose, data, 3600)}`;

test('health check answers on any host', () => withServer({}, async (port) => {
  const res = await call(port, '/healthz', { host: 'app-walrus-portal-staging.azurewebsites.net' });
  assert.equal(res.status, 200);
}));

test('unknown hosts are refused and alias hosts redirect to the origin', () => withServer({}, async (port) => {
  assert.equal((await call(port, '/', { host: 'evil.example.org' })).status, 421);
  const alias = await call(port, '/ai-cli-tools/?x=1', { host: 'old.example.net' });
  assert.equal(alias.status, 308);
  assert.equal(alias.headers.location, 'https://walrus.example.com/ai-cli-tools/?x=1');
}));

test('the logo is public so the result email can load it', () => withServer({}, async (port) => {
  const res = await call(port, '/ssw-logo.png');
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'image/png');
}));

test('dashboards and the list need a session', () => withServer({}, async (port) => {
  for (const path of ['/', '/ai-cli-tools/', '/ai-cli-tools/walkthrough.mp4']) {
    const res = await call(port, path);
    assert.equal(res.status, 302, path);
    assert.equal(res.headers.location, `/auth/login?returnTo=${encodeURIComponent(path)}`);
  }
}));

test('a login cookie cannot be used as a session cookie', () => withServer({}, async (port) => {
  const res = await call(port, '/', { headers: { cookie: sessionCookie({ sub: 'u1', iss: config.issuer }, 'login') } });
  assert.equal(res.status, 302);
}));

test('a session from another issuer is not accepted', () => withServer({}, async (port) => {
  const res = await call(port, '/', { headers: { cookie: sessionCookie({ sub: 'u1', iss: 'https://other.example.com' }) } });
  assert.equal(res.status, 302);
}));

async function signIn(port, claimsAuth) {
  const login = await call(port, '/auth/login?returnTo=%2Fai-cli-tools%2F');
  assert.equal(login.status, 302);
  assert.match(login.headers.location, /^https:\/\/identity\.example\.com\//);
  const [loginCookie] = login.headers['set-cookie'];
  assert.match(loginCookie, /^__Host-walrus_login_[0-9a-f]{16}=.+; Path=\/; Secure; HttpOnly; SameSite=Lax/);
  return call(port, '/auth/callback?code=c&state=state-1', { headers: { cookie: loginCookie.split(';')[0] } });
}

test('SSW staff sign in and return to the page they asked for', () => withServer({}, async (port) => {
  const res = await signIn(port);
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, '/ai-cli-tools/');
  const session = res.headers['set-cookie'].find((c) => c.startsWith('__Host-walrus_session='));
  assert.match(session, /Max-Age=43200/);
  const page = await call(port, '/', { headers: { cookie: session.split(';')[0] } });
  assert.equal(page.status, 200);
  assert.match(page.body, /jane@ssw\.com\.au/);
  const hint = res.headers['set-cookie'].find((c) => c.startsWith('__Host-walrus_idt='));
  assert.match(hint, /HttpOnly/);
  const out = await call(port, '/auth/logout', { method: 'POST', headers: { cookie: hint.split(';')[0] } });
  assert.equal(out.headers.location, 'https://identity.example.com/connect/endsession?id_token_hint=header.payload.signature');
}));

for (const [label, claims] of [
  ['another domain', { ...staff, email: 'jane@gmail.com' }],
  ['a look-alike domain', { ...staff, email: 'jane@evilssw.com.au' }],
  ['an unverified email', { ...staff, email_verified: false }],
  ['email_verified as a string', { ...staff, email_verified: 'true' }],
]) {
  test(`sign-in is refused for ${label}`, () => withServer({ auth: fakeAuth(claims) }, async (port) => {
    const res = await signIn(port);
    assert.equal(res.status, 403);
    assert.ok(!(res.headers['set-cookie'] || []).some((c) => c.startsWith('__Host-walrus_session=') && !c.includes('Max-Age=0')));
  }));
}

test('a callback without its login cookie is refused', () => withServer({}, async (port) => {
  const res = await call(port, '/auth/callback?code=c&state=state-1');
  assert.equal(res.status, 400);
}));

test('the survey list shows titles from metadata, escaped', () => withServer({}, async (port) => {
  const res = await call(port, '/', { headers: { cookie: sessionCookie() } });
  assert.match(res.body, /AI CLI tools &lt;b&gt;/);
  assert.match(res.body, /href="\/ai-cli-tools\/"/);
  assert.match(res.body, /28\/11\/2026/);
}));

test('a survey path without a slash redirects, so relative links work', () => withServer({}, async (port) => {
  const res = await call(port, '/ai-cli-tools', { headers: { cookie: sessionCookie() } });
  assert.equal(res.status, 301);
  assert.equal(res.headers.location, '/ai-cli-tools/');
}));

test('a signed-in person gets the dashboard from private storage', () => withServer({}, async (port) => {
  const res = await call(port, '/ai-cli-tools/', { headers: { cookie: sessionCookie() } });
  assert.equal(res.status, 200);
  assert.equal(res.body, '<html>dashboard</html>');
  assert.equal(res.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(res.headers['cache-control'], 'private, no-cache');
}));

test('a dashboard is gzipped for a browser that accepts it, and plain for one that does not', () => withServer({}, async (port) => {
  const zipped = await call(port, '/ai-cli-tools/', { headers: { cookie: sessionCookie(), 'accept-encoding': 'gzip, deflate, br' } });
  assert.equal(zipped.status, 200);
  assert.equal(zipped.headers['content-encoding'], 'gzip');
  assert.equal(zipped.headers.vary, 'Accept-Encoding');
  assert.equal(zipped.headers['content-length'], undefined);
  assert.equal(gunzipSync(zipped.raw).toString(), '<html>dashboard</html>');
  const plain = await call(port, '/ai-cli-tools/', { headers: { cookie: sessionCookie() } });
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.equal(plain.headers.vary, 'Accept-Encoding');
  assert.equal(plain.body, '<html>dashboard</html>');
}));

test('the recap video is never gzipped, so ranges stay byte ranges', () => withServer({}, async (port) => {
  const res = await call(port, '/ai-cli-tools/walkthrough.mp4', { headers: { cookie: sessionCookie(), 'accept-encoding': 'gzip', range: 'bytes=2-5' } });
  assert.equal(res.status, 206);
  assert.equal(res.headers['content-encoding'], undefined);
  assert.equal(res.body, '2345');
}));

test('portal pages are gzipped too', () => withServer({}, async (port) => {
  const res = await call(port, '/', { headers: { cookie: sessionCookie(), 'accept-encoding': 'gzip' } });
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-encoding'], 'gzip');
  assert.match(gunzipSync(res.raw).toString(), /AI CLI tools &lt;b&gt;/);
}));

test('the recap video supports range requests', () => withServer({}, async (port) => {
  const headers = { cookie: sessionCookie(), range: 'bytes=2-5' };
  const res = await call(port, '/ai-cli-tools/walkthrough.mp4', { headers });
  assert.equal(res.status, 206);
  assert.equal(res.body, '2345');
  assert.equal(res.headers['content-range'], 'bytes 2-5/10');
  const suffix = await call(port, '/ai-cli-tools/walkthrough.mp4', { headers: { ...headers, range: 'bytes=-3' } });
  assert.equal(suffix.body, '789');
  const bad = await call(port, '/ai-cli-tools/walkthrough.mp4', { headers: { ...headers, range: 'bytes=20-' } });
  assert.equal(bad.status, 416);
}));

test('missing and escaping paths answer 404', () => withServer({}, async (port) => {
  for (const path of ['/nope/', '/a/%2F/b', '/a/%00/b', '/a/%5C/b']) {
    const res = await call(port, path, { headers: { cookie: sessionCookie() } });
    assert.equal(res.status, 404, path);
  }
}));

test('dashboards are read-only', () => withServer({}, async (port) => {
  const res = await call(port, '/ai-cli-tools/', { method: 'POST', headers: { cookie: sessionCookie() } });
  assert.equal(res.status, 405);
}));

test('sign out clears the session and goes to IdentityServer', () => withServer({}, async (port) => {
  const res = await call(port, '/auth/logout', { method: 'POST', headers: { cookie: sessionCookie() } });
  assert.equal(res.status, 303);
  assert.equal(res.headers.location, 'https://identity.example.com/connect/endsession');
  assert.match(res.headers['set-cookie'][0], /^__Host-walrus_session=; .*Max-Age=0/);
  assert.match(res.headers['set-cookie'][1], /^__Host-walrus_idt=; .*Max-Age=0/);
}));

test('a dashboard can ask who is signed in', () => withServer({}, async (port) => {
  const res = await call(port, '/auth/me', { headers: { cookie: sessionCookie() } });
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), { email: 'jane@ssw.com.au', name: 'Jane' });
  const anon = await call(port, '/auth/me');
  assert.equal(anon.status, 401);
  assert.equal(anon.headers.location, undefined);
}));

test('the portal walrus mark is the same file as the dashboards', async () => {
  const { readFile } = await import('node:fs/promises');
  const portal = await readFile(new URL('../public/walrus-logo.svg', import.meta.url), 'utf8');
  const dashboards = await readFile(new URL('../../templates/assets/walrus-logo.svg', import.meta.url), 'utf8');
  assert.equal(portal, dashboards, 'copy templates/assets/walrus-logo.svg to portal/public/');
});

test('the walrus eyes follow the pointer on the portal and the dashboards', async () => {
  const { readFile } = await import('node:fs/promises');
  const svg = await readFile(new URL('../public/walrus-logo.svg', import.meta.url), 'utf8');
  // Each pupil comes straight after its eye's white, which is where the scripts measure from.
  assert.equal((svg.match(/<circle cx="[\d.]+" cy="22.5" r="3.2" fill="#ffffff"\/>\s*<circle class="walrus-pupil"/g) || []).length, 2);
  for (const file of ['../public/walrus.js', '../../templates/survey-dashboard.html']) {
    const js = await readFile(new URL(file, import.meta.url), 'utf8');
    assert.match(js, /querySelectorAll\('\.walrus-mark \.walrus-pupil'\)|querySelectorAll\('\.walrus-pupil'\)/, file);
    assert.match(js, /addEventListener\('pointermove'/, file);
    assert.match(js, /prefers-reduced-motion: reduce/, file);
  }
});

test('sign-ins and dashboard views are logged with the email', async () => {
  const events = [];
  await withServer({ events }, async (port) => {
    const cookie = sessionCookie();
    await call(port, '/ai-cli-tools/', { headers: { cookie } });
    await call(port, '/ai-cli-tools/walkthrough.mp4', { headers: { cookie } });
    await call(port, '/', { headers: { cookie } });
  });
  assert.deepEqual(events, [{ walrusEvent: 'DashboardView', email: 'jane@ssw.com.au', survey: 'ai-cli-tools' }]);
});

test('a sign-in is logged once, and a refused sign-in is not', async () => {
  const events = [];
  await withServer({ events }, async (port) => { await signIn(port); });
  assert.deepEqual(events, [{ walrusEvent: 'SignIn', email: 'jane@ssw.com.au' }]);
  const refused = [];
  await withServer({ events: refused, auth: fakeAuth({ ...staff, email: 'jane@gmail.com' }) }, async (port) => { await signIn(port); });
  assert.deepEqual(refused, []);
});

test('config rejects unsafe settings', () => {
  const base = { PORTAL_ORIGIN: 'https://walrus.example.com', DASHBOARD_STORAGE_ACCOUNT: 'sawalrustestweb', PORTAL_SESSION_KEY: KEY.toString('base64') };
  assert.equal(loadConfig(base).clientId, 'ssw-walrus-portal');
  assert.equal(loadConfig(base).issuer, 'https://identity.ssw.com.au');
  assert.throws(() => loadConfig({ ...base, DASHBOARD_CONTAINER: '$web' }), /private container/);
  assert.throws(() => loadConfig({ ...base, PORTAL_ORIGIN: 'http://walrus.example.com' }), /HTTPS origin/);
  assert.throws(() => loadConfig({ ...base, PORTAL_ORIGIN: 'https://walrus.example.com/x' }), /HTTPS origin/);
  assert.throws(() => loadConfig({ ...base, PORTAL_SESSION_KEY: 'c2hvcnQ=' }), /32 bytes/);
  assert.throws(() => loadConfig({ ...base, PORTAL_SESSION_KEY: undefined }), /PORTAL_SESSION_KEY is required/);
});

test('helpers keep paths and return targets inside the portal', () => {
  assert.equal(blobName('/ai-cli-tools/'), 'ai-cli-tools/index.html');
  assert.equal(blobName('/ai-cli-tools/walkthrough.mp4'), 'ai-cli-tools/walkthrough.mp4');
  assert.equal(blobName('/%2e%2e/x'), null);
  assert.equal(safeReturnTo('//evil.example.org/'), '/');
  assert.equal(safeReturnTo('https://evil.example.org/'), '/');
  assert.equal(safeReturnTo('/auth/login'), '/');
  assert.equal(safeReturnTo('/ai-cli-tools/?a=1'), '/ai-cli-tools/?a=1');
  assert.equal(isSswStaff(staff), true);
});

// --- Cross-survey page seams (the warehouse contract) ---

test('cross-survey pages need a session', () => withServer({}, async (port) => {
  for (const path of ['/people', '/people/ava-nguyen', '/compare', '/rules/ai-cli-tools', '/insights', '/api/history/ai-cli-tools']) {
    const res = await call(port, path);
    assert.equal(res.status, 302, path);
  }
}));

test('a page that is not built yet answers 501', async () => {
  const out = await notBuiltYet('Example')();
  assert.equal(out.status, 501);
  assert.match(out.html, /Example page is not built yet/);
});

test('page routes receive the warehouse database and can answer JSON', async () => {
  const seen = [];
  pageRoutes.unshift({ name: 'probe', match: (p) => (p === '/probe-route' ? {} : null), handle: async ({ db }) => { seen.push(db); return { status: 200, json: { ok: true } }; } });
  try {
    await withServer({ warehouse: { get: async () => 'the-db' } }, async (port) => {
      const res = await call(port, '/probe-route', { headers: { cookie: sessionCookie() } });
      assert.equal(res.status, 200);
      assert.equal(res.headers['content-type'], 'application/json; charset=utf-8');
      assert.deepEqual(JSON.parse(res.body), { ok: true });
    });
  } finally {
    pageRoutes.shift();
  }
  assert.deepEqual(seen, ['the-db']);
});

test('/assets/portal-pages.css is public', () => withServer({}, async (port) => {
  const res = await call(port, '/assets/portal-pages.css');
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'text/css; charset=utf-8');
}));

test('pages link the script and stylesheets by content hash, and the server ignores the hash', () => withServer({}, async (port) => {
  const html = shell('Test', '<p>x</p>', null, { styles: ['insights'] });
  for (const path of ['/walrus.js', '/portal.css', '/assets/insights.css']) {
    const m = html.match(new RegExp(`"(${path.replace(/[./]/g, '\\$&')}\\?v=[0-9a-f]{10})"`));
    assert.ok(m, `${path} has a ?v= hash`);
    const res = await call(port, m[1]);
    assert.equal(res.status, 200, m[1]);
  }
}));

test('avatars crop profile photos from the top, so the head is not cut off', async () => {
  const { readFileSync } = await import('node:fs');
  const css = readFileSync(new URL('../public/assets/portal-pages.css', import.meta.url), 'utf8');
  const rule = css.match(/^\.avatar \{[^}]*\}/m)?.[0] ?? '';
  assert.match(rule, /object-fit: cover/);
  assert.match(rule, /object-position: 50% 0/);
});

test('/assets cannot escape the assets folder', () => withServer({}, async (port) => {
  for (const path of ['/assets/../src/app.js', '/assets/%2e%2e/src/app.js', '/assets/missing.css', '/assets/x.html']) {
    const res = await call(port, path);
    assert.notEqual(res.status, 200, path);
    assert.doesNotMatch(res.body, /createHandler/, path);
  }
}));

test('page CSP allows SSW.People photos and only same-origin scripts', () => withServer({}, async (port) => {
  const res = await call(port, '/', { headers: { cookie: sessionCookie() } });
  assert.match(res.headers['content-security-policy'], /img-src 'self' https:\/\/raw\.githubusercontent\.com/);
  assert.match(res.headers['content-security-policy'], /script-src 'self'/);
}));

test('config reads the data container and refuses $web', () => {
  const base = { PORTAL_ORIGIN: 'https://walrus.example.com', DASHBOARD_STORAGE_ACCOUNT: 'sawalrustestweb', PORTAL_SESSION_KEY: KEY.toString('base64') };
  assert.equal(loadConfig(base).dataContainer, 'data');
  assert.equal(loadConfig({ ...base, DATA_CONTAINER: 'history' }).dataContainer, 'history');
  assert.throws(() => loadConfig({ ...base, DATA_CONTAINER: '$web' }), /private container/);
});

test('signed-in pages show the section nav', () => withServer({}, async (port) => {
  const res = await call(port, '/', { headers: { cookie: sessionCookie() } });
  for (const href of ['/people', '/compare', '/rules', '/insights']) assert.match(res.body, new RegExp(`href="${href}"`));
}));
