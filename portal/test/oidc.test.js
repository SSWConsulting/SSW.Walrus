import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, createSign, generateKeyPairSync } from 'node:crypto';
import * as oidc from 'openid-client';
import { createAuth } from '../src/auth.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' };
const b64 = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');

function signJwt(payload) {
  const input = `${b64({ alg: 'RS256', typ: 'JWT', kid: 'k1' })}.${b64(payload)}`;
  return `${input}.${createSign('RSA-SHA256').update(input).sign(privateKey).toString('base64url')}`;
}

// The smallest IdentityServer that openid-client will talk to: discovery, keys, token.
async function mockIssuer({ claims, nonceOverride }) {
  const seen = {};
  const server = createServer(async (req, res) => {
    const issuer = `http://127.0.0.1:${server.address().port}`;
    const json = (body) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.url === '/.well-known/openid-configuration') {
      return json({
        issuer, authorization_endpoint: `${issuer}/connect/authorize`, token_endpoint: `${issuer}/connect/token`,
        jwks_uri: `${issuer}/jwks`, end_session_endpoint: `${issuer}/connect/endsession`,
        id_token_signing_alg_values_supported: ['RS256'], code_challenge_methods_supported: ['S256'],
      });
    }
    if (req.url === '/jwks') return json({ keys: [jwk] });
    if (req.url === '/connect/token') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const form = new URLSearchParams(body);
      seen.verifier = form.get('code_verifier');
      seen.clientId = form.get('client_id');
      const now = Math.floor(Date.now() / 1000);
      return json({
        access_token: 'at', token_type: 'Bearer', expires_in: 3600,
        id_token: signJwt({ iss: issuer, aud: 'ssw-walrus-portal', iat: now, exp: now + 300, nonce: nonceOverride || seen.nonce, ...claims }),
      });
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, seen, issuer: `http://127.0.0.1:${server.address().port}` };
}

const configFor = (issuer) => ({ issuer, clientId: 'ssw-walrus-portal', origin: 'https://walrus.example.com', redirectUri: 'https://walrus.example.com/auth/callback' });

test('a full sign-in returns the signed ID token claims', async () => {
  const mock = await mockIssuer({ claims: { sub: 'u1', email: 'jane@ssw.com.au', email_verified: true } });
  try {
    const auth = await createAuth(configFor(mock.issuer), { execute: [oidc.allowInsecureRequests] });
    const { url, transaction } = await auth.begin();
    const authorize = new URL(url);
    assert.equal(authorize.searchParams.get('client_id'), 'ssw-walrus-portal');
    assert.equal(authorize.searchParams.get('scope'), 'openid profile email');
    assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(authorize.searchParams.get('redirect_uri'), 'https://walrus.example.com/auth/callback');
    assert.equal(authorize.searchParams.get('code_challenge'), createHash('sha256').update(transaction.verifier).digest('base64url'));
    mock.seen.nonce = transaction.nonce;

    const { claims, idToken } = await auth.finish(new URL(`https://walrus.example.com/auth/callback?code=abc&state=${transaction.state}`), transaction);
    assert.equal(claims.email, 'jane@ssw.com.au');
    assert.equal(claims.email_verified, true);
    assert.equal(mock.seen.verifier, transaction.verifier);
    assert.equal(mock.seen.clientId, 'ssw-walrus-portal');

    const logout = new URL(auth.logoutUrl(idToken));
    assert.equal(logout.pathname, '/connect/endsession');
    assert.equal(logout.searchParams.get('id_token_hint'), idToken);
    assert.equal(logout.searchParams.get('post_logout_redirect_uri'), 'https://walrus.example.com/auth/signed-out');
    assert.equal(new URL(auth.logoutUrl()).searchParams.get('post_logout_redirect_uri'), null);
  } finally {
    mock.server.close();
  }
});

test('an ID token with the wrong nonce is rejected', async () => {
  const mock = await mockIssuer({ claims: { sub: 'u1', email: 'jane@ssw.com.au', email_verified: true }, nonceOverride: 'replayed' });
  try {
    const auth = await createAuth(configFor(mock.issuer), { execute: [oidc.allowInsecureRequests] });
    const { transaction } = await auth.begin();
    await assert.rejects(auth.finish(new URL(`https://walrus.example.com/auth/callback?code=abc&state=${transaction.state}`), transaction));
  } finally {
    mock.server.close();
  }
});

test('a callback with another state is rejected', async () => {
  const mock = await mockIssuer({ claims: { sub: 'u1' } });
  try {
    const auth = await createAuth(configFor(mock.issuer), { execute: [oidc.allowInsecureRequests] });
    const { transaction } = await auth.begin();
    await assert.rejects(auth.finish(new URL('https://walrus.example.com/auth/callback?code=abc&state=other'), transaction));
  } finally {
    mock.server.close();
  }
});
