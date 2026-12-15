// Origins are compared as strings in several places (redirect URI, Host check),
// so they must be bare HTTPS origins: no path, query, fragment or credentials.
function httpsOrigin(value, name) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error(`${name} must be an HTTPS origin`);
  }
  return url;
}

const YAKSHAVER_EMBED_URL = 'https://portal.yakshaver.ai/embed.js';

// YakShaver Anywhere is off until a widget key is set. The key is a public one (yak_pub_...): YakShaver
// limits it to the widget's allowed origins, so it is safe in the page source.
function yakShaverConfig(env) {
  const key = (env.YAKSHAVER_EMBED_KEY || '').trim();
  if (!key) return null;
  if (!/^yak_pub_[A-Za-z0-9]+$/.test(key)) throw new Error('YAKSHAVER_EMBED_KEY must be a public yak_pub_ key');
  const url = new URL(env.YAKSHAVER_EMBED_URL || YAKSHAVER_EMBED_URL);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('YAKSHAVER_EMBED_URL must be an HTTPS URL');
  return { scriptUrl: url.href, key, origin: url.origin };
}

export function loadConfig(env = process.env) {
  for (const name of ['PORTAL_ORIGIN', 'DASHBOARD_STORAGE_ACCOUNT', 'PORTAL_SESSION_KEY']) {
    if (!env[name]) throw new Error(`${name} is required`);
  }
  const origin = httpsOrigin(env.PORTAL_ORIGIN, 'PORTAL_ORIGIN');
  const issuer = httpsOrigin(env.OIDC_ISSUER || 'https://identity.ssw.com.au', 'OIDC_ISSUER');
  if (!/^[a-z0-9]{3,24}$/.test(env.DASHBOARD_STORAGE_ACCOUNT)) throw new Error('Invalid DASHBOARD_STORAGE_ACCOUNT');
  const container = env.DASHBOARD_CONTAINER || 'reports';
  // $web is the public static website: serving it here would sign people in to read public files.
  if (container === '$web') throw new Error('DASHBOARD_CONTAINER must be a private container, not $web');
  // walrus.db (the cross-survey history) is read from this private container.
  const dataContainer = env.DATA_CONTAINER || 'data';
  if (dataContainer === '$web') throw new Error('DATA_CONTAINER must be a private container, not $web');
  const sessionKey = Buffer.from(env.PORTAL_SESSION_KEY, 'base64');
  if (sessionKey.length !== 32) throw new Error('PORTAL_SESSION_KEY must be 32 bytes, base64-encoded');
  const extraHosts = (env.PORTAL_ALIAS_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  return {
    origin: origin.origin,
    host: origin.host,
    // Other hosts that reach this app (for example the azurewebsites.net name after a
    // custom domain is added). They redirect to the origin so the sign-in cookie has one home.
    aliasHosts: new Set(extraHosts.filter((h) => h !== origin.host)),
    issuer: issuer.origin,
    clientId: env.OIDC_CLIENT_ID || 'ssw-walrus-portal',
    redirectUri: `${origin.origin}/auth/callback`,
    account: env.DASHBOARD_STORAGE_ACCOUNT,
    container,
    dataContainer,
    // Local copy of walrus.db. App Service keeps /tmp per instance, which is all this needs.
    warehousePath: env.WALRUS_DB_PATH || '/tmp/walrus.db',
    sessionKey,
    yakShaver: yakShaverConfig(env),
    port: Number(env.PORT || 8080),
  };
}

export function normalizedEmail(value) {
  if (typeof value !== 'string' || value.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(value)) return null;
  return value.toLowerCase();
}

// The ssw-walrus-portal client accepts every IdentityServer provider (Apple, Google, GitHub,
// and Microsoft for any account or tenant), and email_verified only means IdentityServer
// once confirmed the address. These two checks are the only thing that limits access to
// SSW people. The same rule as the SSW.Tiger portal.
export function isSswStaff(claims) {
  const email = normalizedEmail(claims?.email);
  return typeof claims?.sub === 'string' && claims.sub.length > 0 && claims.sub.length <= 256
    && claims.email_verified === true && email?.split('@')[1] === 'ssw.com.au';
}

export function safeReturnTo(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || /[\\\r\n]/.test(value)) return '/';
  try {
    const url = new URL(value, 'https://return.invalid');
    if (url.origin !== 'https://return.invalid' || url.pathname.startsWith('//') || /^\/auth(?:\/|$)/.test(url.pathname)) return '/';
    return `${url.pathname}${url.search}`;
  } catch {
    return '/';
  }
}

const safeSegment = (part) => Boolean(part) && part !== '.' && part !== '..' && !/[\\/\u0000-\u001f\u007f]/.test(part);

// Map a request path to a blob name: /{survey}/ and /{survey} serve {survey}/index.html.
// Returns null for anything that could escape a survey folder.
export function blobName(pathname) {
  let parts;
  try {
    parts = pathname.split('/').filter(Boolean).map(decodeURIComponent);
  } catch {
    return null;
  }
  if (!parts.length || !parts.every(safeSegment)) return null;
  if (parts.length === 1 || pathname.endsWith('/')) parts.push('index.html');
  return parts.join('/');
}
