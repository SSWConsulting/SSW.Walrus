import * as oidc from 'openid-client';

// Public client (no secret): Authorization Code + PKCE S256. No refresh tokens are
// requested because the portal never calls an API as the user; when the session
// cookie expires the user signs in again, which SSO normally completes without a prompt.
export async function createAuth(config, options = {}) {
  const client = await oidc.discovery(new URL(config.issuer), config.clientId,
    { token_endpoint_auth_method: 'none' }, oidc.None(), options);
  return {
    async begin() {
      const verifier = oidc.randomPKCECodeVerifier();
      const state = oidc.randomState();
      const nonce = oidc.randomNonce();
      const url = oidc.buildAuthorizationUrl(client, {
        redirect_uri: config.redirectUri,
        response_type: 'code',
        scope: 'openid profile email',
        code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
        code_challenge_method: 'S256',
        state,
        nonce,
      });
      return { url: url.href, transaction: { verifier, state, nonce } };
    },
    async finish(callbackUrl, transaction) {
      const tokens = await oidc.authorizationCodeGrant(client, callbackUrl, {
        pkceCodeVerifier: transaction.verifier,
        expectedState: transaction.state,
        expectedNonce: transaction.nonce,
        idTokenExpected: true,
      });
      return { claims: tokens.claims(), idToken: tokens.id_token };
    },
    // Duende reads post_logout_redirect_uri only together with id_token_hint. Without the
    // hint the user still signs out, but IdentityServer asks first and shows no link back.
    logoutUrl(idToken) {
      const signedOut = `${config.origin}/auth/signed-out`;
      if (!client.serverMetadata().end_session_endpoint) return signedOut;
      const params = idToken ? { id_token_hint: idToken, post_logout_redirect_uri: signedOut } : {};
      return oidc.buildEndSessionUrl(client, params).href;
    },
  };
}
