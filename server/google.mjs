// memsim Google sign-in: OAuth 2.0 authorization code flow + PKCE + OIDC.
// No dependencies: the token exchange is one fetch to Google over TLS.
//
// Google sign-in proves who a person is to memsim. It has nothing to do with
// Claude: the Memory Agent always runs on this machine's Claude Code login.

import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);

export const OAUTH_COOKIE = 'memsim_oauth';
export const OAUTH_COOKIE_MAX_AGE_S = 10 * 60;

export class GoogleAuthError extends Error {
  constructor(code, detail) {
    super(`google sign-in failed: ${code}${detail ? ` (${detail})` : ''}`);
    this.code = code;
  }
}

export function googleConfig(publicUrl) {
  return {
    clientId: process.env.GOOGLE_CLIENT_ID ?? '',
    clientSecret: process.env.GOOGLE_CLIENT_SECRET ?? '',
    redirectUri: `${publicUrl}/auth/google/callback`,
  };
}

export const googleConfigured = (cfg) => Boolean(cfg.clientId && cfg.clientSecret);

const rand = (n) => randomBytes(n).toString('base64url');

function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Starts a sign-in. Returns the Google URL to redirect to and the value for
 * the short-lived OAUTH_COOKIE that ties the callback to this browser.
 * mode: 'signin' | 'link' (link Google to the already signed-in account)
 */
export function beginGoogleAuth(cfg, mode = 'signin') {
  const state = rand(24), nonce = rand(24), verifier = rand(32);
  const url = new URL(AUTH_URL);
  url.search = new URLSearchParams({
    client_id: cfg.clientId,
    redirect_uri: cfg.redirectUri,
    response_type: 'code',
    scope: 'openid email profile',
    state,
    nonce,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    prompt: 'select_account',
  });
  return { url: url.href, cookieValue: [state, nonce, verifier, mode].join('.') };
}

/** Mode stored in the cookie, readable before the exchange finishes. */
export const cookieMode = (cookieValue) => (cookieValue ?? '').split('.')[3] === 'link' ? 'link' : 'signin';

/** Completes a sign-in. Returns the verified Google identity. */
export async function finishGoogleAuth(cfg, { code, state, cookieValue }) {
  const [expectedState, nonce, verifier] = (cookieValue ?? '').split('.');
  if (!expectedState || !state || !safeEqual(state, expectedState)) throw new GoogleAuthError('state');
  if (!code) throw new GoogleAuthError('code');

  let res;
  try {
    res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        redirect_uri: cfg.redirectUri,
        grant_type: 'authorization_code',
        code_verifier: verifier,
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    throw new GoogleAuthError('network', err.message);
  }
  const tokens = await res.json().catch(() => ({}));
  if (!res.ok || !tokens.id_token) throw new GoogleAuthError('exchange', tokens.error);

  let claims;
  try {
    claims = JSON.parse(Buffer.from(tokens.id_token.split('.')[1], 'base64url').toString('utf8'));
  } catch {
    throw new GoogleAuthError('token');
  }

  // The ID token came straight from Google's token endpoint over TLS, so per
  // OIDC Core 3.1.3.7 the TLS server check stands in for a signature check.
  // The claims still have to belong to this app and this login attempt.
  if (!ISSUERS.has(claims.iss)) throw new GoogleAuthError('issuer');
  if (claims.aud !== cfg.clientId) throw new GoogleAuthError('audience');
  if (!claims.exp || claims.exp * 1000 < Date.now()) throw new GoogleAuthError('expired');
  if (!nonce || !safeEqual(claims.nonce ?? '', nonce)) throw new GoogleAuthError('nonce');
  if (!claims.sub || !claims.email || claims.email_verified !== true) throw new GoogleAuthError('unverified');

  return {
    sub: String(claims.sub),
    email: claims.email.toLowerCase(),
    name: (claims.name || claims.email.split('@')[0]).slice(0, 80),
    picture: typeof claims.picture === 'string' ? claims.picture : null,
  };
}
