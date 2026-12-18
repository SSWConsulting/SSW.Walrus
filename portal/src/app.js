import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { createGzip, gzipSync } from 'node:zlib';
import { blobName, isSswStaff, normalizedEmail, safeReturnTo } from './config.js';
import { seal, unseal } from './session.js';
import { matchRoute } from './pages/index.js';
import { messagePage, signInButton } from './views.js';

const SESSION = '__Host-walrus_session';
// The ID token is kept only as the sign-out hint. It has its own cookie, so if a browser
// drops it for its size, sign-in still works and only the link back after sign-out is lost.
const ID_TOKEN = '__Host-walrus_idt';
const MAX_COOKIE = 3800;
const SESSION_SECONDS = 12 * 60 * 60;
const LOGIN_SECONDS = 10 * 60;
// One login cookie per sign-in attempt, keyed by its state, so two tabs signing in at
// the same time do not overwrite each other's PKCE verifier.
const loginCookie = (state) => `__Host-walrus_login_${createHash('sha256').update(String(state)).digest('hex').slice(0, 16)}`;

const PUBLIC_FILES = {
  // The result email loads the logo by absolute URL before anyone signs in.
  '/ssw-logo.png': { file: new URL('../public/ssw-logo.png', import.meta.url), type: 'image/png', cache: 'public, max-age=86400' },
  '/portal.css': { file: new URL('../public/portal.css', import.meta.url), type: 'text/css; charset=utf-8', cache: 'public, max-age=3600' },
  '/walrus-logo.svg': { file: new URL('../public/walrus-logo.svg', import.meta.url), type: 'image/svg+xml', cache: 'public, max-age=86400' },
  '/walrus.js': { file: new URL('../public/walrus.js', import.meta.url), type: 'application/javascript; charset=utf-8', cache: 'public, max-age=3600' },
  // The YakShaver loader. It holds no key: the page passes the one /auth/me returns.
  '/yakshaver.js': { file: new URL('../public/yakshaver.js', import.meta.url), type: 'application/javascript; charset=utf-8', cache: 'public, max-age=3600' },
};

// Static page assets (CSS/JS/SVG for the cross-survey pages). Public: they hold no survey data.
const ASSETS_DIR = new URL('../public/assets/', import.meta.url);
const ASSET_RE = /^\/assets\/([a-z0-9][a-z0-9-]*\.(css|js|svg))$/;
const ASSET_TYPES = { css: 'text/css; charset=utf-8', js: 'application/javascript; charset=utf-8', svg: 'image/svg+xml' };

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.gif': 'image/gif', '.ico': 'image/x-icon', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.woff': 'font/woff', '.woff2': 'font/woff2',
};

const cookie = (name, value, age) => `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${age}`;

function readCookies(req) {
  const jar = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) jar[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return jar;
}

// Text compresses to a fraction of its size; a dashboard is 200 KB to 1 MB of HTML. Images and
// video are compressed already, and a range of a gzipped body would not be a range of the file.
const COMPRESSIBLE = /^(text\/|application\/(json|javascript)|image\/svg\+xml)/;
const acceptsGzip = (req) => /\bgzip\b/.test(req.headers['accept-encoding'] || '');

function send(req, res, status, type, body, headers = {}) {
  // A page smaller than one packet gains nothing from gzip.
  const zip = COMPRESSIBLE.test(type) && body != null && Buffer.byteLength(body) >= 1024;
  if (zip && acceptsGzip(req)) {
    res.writeHead(status, { 'Content-Type': type, ...headers, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' });
    return res.end(req.method === 'HEAD' ? undefined : gzipSync(body));
  }
  res.writeHead(status, { 'Content-Type': type, ...headers, ...(zip ? { Vary: 'Accept-Encoding' } : {}) });
  return res.end(req.method === 'HEAD' ? undefined : body);
}

const html = (req, res, status, body) => send(req, res, status, 'text/html; charset=utf-8', body);

function redirect(res, location, status = 302) {
  res.writeHead(status, { Location: location });
  res.end();
}

// A single "bytes=start-end" range; browsers need this to seek in the recap video.
function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header || '');
  if (!match || (!match[1] && !match[2])) return null;
  let start; let end;
  if (match[1]) {
    start = Number(match[1]);
    end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  } else {
    start = Math.max(size - Number(match[2]), 0);
    end = size - 1;
  }
  return start <= end && start < size ? { start, end } : 'unsatisfiable';
}

// warehouse: { get() -> Promise<DatabaseSync | null> } (src/warehouse.js), or null when not configured.
export function createHandler({ config, auth, reports, warehouse = null, logger = console }) {
  // One JSON line per sign-in and per dashboard view. App Service sends console output to the
  // Log Analytics workspace (AppServiceConsoleLogs), where infra/queries/ reads it back.
  const track = (event, fields) => logger.info(JSON.stringify({ walrusEvent: event, ...fields }));
  // SSW.People profile photos come from raw.githubusercontent.com. YakShaver's embed.js draws the
  // "Report a bug" button and opens its recorder in an iframe, both from the widget's own origin.
  const yakShaver = config.yakShaver?.origin ? ` ${config.yakShaver.origin}` : '';
  const pageCsp = `default-src 'self'; img-src 'self' https://raw.githubusercontent.com; script-src 'self'${yakShaver}; style-src 'self'; frame-src 'self'${yakShaver}; frame-ancestors 'none'; form-action 'self' ${config.issuer}; base-uri 'none'`;

  async function streamBlob(req, res, name) {
    const blob = reports.getBlobClient(name);
    let props;
    try {
      props = await blob.getProperties();
    } catch (error) {
      if (error.statusCode === 404) return html(req, res, 404, messagePage('Not found', 'There is no dashboard at this address.', '<a class="button" href="/">All dashboards</a>'));
      throw error;
    }
    const size = props.contentLength;
    const ext = name.slice(name.lastIndexOf('.')).toLowerCase();
    const type = props.contentType && props.contentType !== 'application/octet-stream' ? props.contentType : (TYPES[ext] || 'application/octet-stream');
    const compressible = COMPRESSIBLE.test(type);
    const headers = {
      'Content-Type': type,
      ...(compressible ? { Vary: 'Accept-Encoding' } : { 'Accept-Ranges': 'bytes' }),
      ETag: props.etag,
      'Last-Modified': props.lastModified.toUTCString(),
      // Revalidate every time so a re-deployed dashboard shows at once; private keeps shared caches out.
      'Cache-Control': 'private, no-cache',
      'Content-Security-Policy': "frame-ancestors 'self'",
    };
    if (req.headers['if-none-match'] && req.headers['if-none-match'] === props.etag) {
      res.writeHead(304, headers);
      return res.end();
    }
    if (compressible && acceptsGzip(req)) {
      res.writeHead(200, { ...headers, 'Content-Encoding': 'gzip' });
      if (req.method === 'HEAD' || size === 0) return res.end();
      const download = await blob.download(0, size);
      return pipeline(download.readableStreamBody, createGzip(), res);
    }
    const range = compressible ? null : parseRange(req.headers.range, size);
    if (range === 'unsatisfiable') {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      return res.end();
    }
    const start = range ? range.start : 0;
    const length = range ? range.end - range.start + 1 : size;
    res.writeHead(range ? 206 : 200, {
      ...headers,
      'Content-Length': length,
      ...(range ? { 'Content-Range': `bytes ${range.start}-${range.end}/${size}` } : {}),
    });
    if (req.method === 'HEAD' || length === 0) return res.end();
    const download = await blob.download(start, length);
    await pipeline(download.readableStreamBody, res);
  }

  return async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    try {
      const readOnly = req.method === 'GET' || req.method === 'HEAD';
      // Before the host check: App Service probes the instance by its default host name.
      if (req.url === '/healthz' && readOnly) return send(req, res, 200, 'application/json', '{"status":"ok"}');

      const host = (req.headers.host || '').toLowerCase();
      if (config.aliasHosts.has(host)) return redirect(res, `${config.origin}${safeReturnTo(req.url)}`, 308);
      if (host !== config.host) return html(req, res, 421, messagePage('Unknown host', 'Use the Walrus portal address.'));

      const url = new URL(req.url, config.origin);
      const asset = PUBLIC_FILES[url.pathname];
      if (asset && readOnly) {
        return send(req, res, 200, asset.type, await readFile(asset.file), { 'Cache-Control': asset.cache });
      }
      const assetMatch = readOnly && ASSET_RE.exec(url.pathname);
      if (assetMatch) {
        let body;
        try {
          body = await readFile(new URL(assetMatch[1], ASSETS_DIR));
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
          return html(req, res, 404, messagePage('Not found', 'There is no file at this address.'));
        }
        return send(req, res, 200, ASSET_TYPES[assetMatch[2]], body, { 'Cache-Control': 'public, max-age=300' });
      }

      res.setHeader('Content-Security-Policy', pageCsp);
      const jar = readCookies(req);

      if (url.pathname === '/auth/login' && req.method === 'GET') {
        const { url: target, transaction } = await auth.begin();
        const value = seal(config.sessionKey, 'login', { ...transaction, returnTo: safeReturnTo(url.searchParams.get('returnTo')) }, LOGIN_SECONDS);
        res.setHeader('Set-Cookie', cookie(loginCookie(transaction.state), value, LOGIN_SECONDS));
        return redirect(res, target);
      }

      if (url.pathname === '/auth/callback' && req.method === 'GET') {
        const state = url.searchParams.get('state');
        const name = loginCookie(state);
        const transaction = unseal(config.sessionKey, 'login', jar[name]);
        const clear = cookie(name, '', 0);
        if (!transaction || transaction.state !== state) {
          res.setHeader('Set-Cookie', clear);
          return html(req, res, 400, messagePage('Sign-in expired', 'This sign-in link has expired or was already used. Please start again.', signInButton));
        }
        if (url.searchParams.has('error')) {
          res.setHeader('Set-Cookie', clear);
          logger.warn('Sign-in returned an error', { error: url.searchParams.get('error') });
          return html(req, res, 401, messagePage('Sign-in did not finish', 'SSW sign-in did not complete. Please try again.', signInButton));
        }
        const { claims, idToken } = await auth.finish(url, transaction);
        if (!isSswStaff(claims)) {
          res.setHeader('Set-Cookie', clear);
          return html(req, res, 403, messagePage('SSW staff only', 'Walrus dashboards are for SSW staff. Sign in with your verified @ssw.com.au account.'));
        }
        const session = seal(config.sessionKey, 'session', {
          sub: claims.sub, email: normalizedEmail(claims.email), name: claims.name || '', iss: config.issuer,
        }, SESSION_SECONDS);
        const hint = idToken ? seal(config.sessionKey, 'id_token', { idToken }, SESSION_SECONDS) : '';
        res.setHeader('Set-Cookie', [clear, cookie(SESSION, session, SESSION_SECONDS),
          ...(hint && hint.length < MAX_COOKIE ? [cookie(ID_TOKEN, hint, SESSION_SECONDS)] : [])]);
        track('SignIn', { email: normalizedEmail(claims.email) });
        return redirect(res, transaction.returnTo);
      }

      if (url.pathname === '/auth/logout' && req.method === 'POST') {
        const hint = unseal(config.sessionKey, 'id_token', jar[ID_TOKEN]);
        res.setHeader('Set-Cookie', [cookie(SESSION, '', 0), cookie(ID_TOKEN, '', 0)]);
        return redirect(res, await auth.logoutUrl(hint?.idToken), 303);
      }

      if (url.pathname === '/auth/signed-out' && readOnly) {
        return html(req, res, 200, messagePage('Signed out', 'You are signed out of Walrus.', signInButton));
      }

      const session = unseal(config.sessionKey, 'session', jar[SESSION]);
      const user = session && session.iss === config.issuer ? session : null;
      if (!readOnly) {
        res.setHeader('Allow', 'GET, HEAD');
        return html(req, res, 405, messagePage('Not allowed', 'This address only supports reading.'));
      }
      // The dashboards are static files, so they ask here who is signed in to show the account bar,
      // and the portal and the dashboards both ask here whether to load the YakShaver widget.
      if (url.pathname === '/auth/me') {
        const yak = config.yakShaver ? { yakshaver: { scriptUrl: config.yakShaver.scriptUrl, key: config.yakShaver.key } } : {};
        return user
          ? send(req, res, 200, 'application/json', JSON.stringify({ email: user.email, name: user.name, ...yak }))
          : send(req, res, 401, 'application/json', '{"signedIn":false}');
      }
      if (!user) return redirect(res, `/auth/login?returnTo=${encodeURIComponent(safeReturnTo(`${url.pathname}${url.search}`))}`);

      const page = matchRoute(url.pathname);
      if (page) {
        const db = warehouse ? await warehouse.get() : null;
        const out = await page.route.handle({ req, url, user, db, params: page.params, reports });
        if (out.json !== undefined) return send(req, res, out.status, 'application/json; charset=utf-8', JSON.stringify(out.json));
        return html(req, res, out.status, out.html);
      }

      // /{survey} must end with a slash, or the dashboard's relative links (the recap video) break.
      const parts = url.pathname.split('/').filter(Boolean);
      if (parts.length === 1 && !url.pathname.endsWith('/') && !parts[0].includes('.')) {
        return redirect(res, `${url.pathname}/${url.search}`, 301);
      }
      const name = blobName(url.pathname);
      if (!name) return html(req, res, 404, messagePage('Not found', 'There is no dashboard at this address.'));
      await streamBlob(req, res, name);
      // A dashboard is one index.html; its video and other files are not separate views.
      // 304 counts too: the dashboards revalidate on every open, so a repeat visit is a 304.
      if (req.method === 'GET' && name.endsWith('/index.html') && (res.statusCode === 200 || res.statusCode === 304)) {
        track('DashboardView', { email: user.email, survey: name.slice(0, -'/index.html'.length) });
      }
      return undefined;
    } catch (error) {
      logger.error('Walrus portal request failed', { path: req.url, code: error.code, message: error.message });
      if (res.headersSent) return res.destroy();
      return html(req, res, 500, messagePage('Something went wrong', 'The portal could not finish this request. Please try again.'));
    }
  };
}
