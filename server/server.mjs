// memsim server: static site + real auth API + Memory Agent chat.
// Only dependency: the Claude Agent SDK (for the chat).
//   Run:  node server/server.mjs      →  http://localhost:3000
//   Config (optional): copy .env.example to .env
//
// Routes
//   GET  /                          public   landing page
//   GET  /signin, /reset            public   auth pages
//   GET  /auth/google               public   start Google sign-in (?mode=link to link while signed in)
//   GET  /auth/google/callback      public   Google redirects back here
//   GET  /api/config                public   which sign-in methods are on
//   POST /api/signup|signin|forgot|reset    public
//   POST /api/signout               auth
//   GET  /api/me                    auth     current user
//   POST /api/account/profile|password|delete|google/unlink          auth
//   GET  /api/account/sessions|activity                              auth
//   POST /api/account/sessions/revoke|revoke-others                  auth
//   GET  /api/chats, /api/chats/:id;  POST /api/chat, /api/chats/:id/delete   auth
//   GET  /api/admin/audit           admin    whole-system audit trail
//   GET  /app/*                     auth     the console (no session? 302 to /signin)
//
// Every state change and every sign-in attempt is written to audit_log.

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  openAuthDb, createUser, findUserByEmail, findUserByGoogleSub, getUserById,
  verifyPassword, hashPassword, passwordProblem, hasPassword, setPassword,
  linkGoogle, unlinkGoogle, updateName, clearPassword, markLogin, deleteUser,
  createSession, getSessionUser, destroySession,
  listSessions, revokeSession, revokeOtherSessions, revokeAllSessions,
  createPasswordReset, resetPassword,
  SESSION_COOKIE, SESSION_MAX_AGE_S,
} from './auth.mjs';
import { audit, isLockedOut, LOCKOUT_MINUTES, userActivity, searchAudit } from './audit.mjs';
import {
  googleConfig, googleConfigured, beginGoogleAuth, finishGoogleAuth, cookieMode,
  GoogleAuthError, OAUTH_COOKIE, OAUTH_COOKIE_MAX_AGE_S,
} from './google.mjs';
import { listChats, getChat, getMessages, createChat, appendExchange, deleteChat } from './chats.mjs';
import { askMemoryAgent } from './agent.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WEB = join(ROOT, 'web');
try { process.loadEnvFile(join(ROOT, '.env')); } catch { /* .env is optional */ }

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');
const SECURE_COOKIES = PUBLIC_URL.startsWith('https://');
const GOOGLE = googleConfig(PUBLIC_URL);
const ADMIN_EMAILS = new Set((process.env.ADMIN_EMAILS ?? '')
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));

// Flip to true once a real email provider (Resend/Postmark/SES…) is wired in.
// While false (local dev), reset links are returned to the browser directly
// instead of being emailed. Do NOT ship that behavior to production.
const MAIL_CONFIGURED = false;

// verified against when an email isn't registered, so response timing
// doesn't reveal which emails exist
const DUMMY_HASH = hashPassword('dummy-timing-pad');

const db = openAuthDb(join(ROOT, 'db', 'memsim.db'));

/* ---------------- helpers ---------------- */

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.js':   'text/javascript; charset=utf-8',
  '.svg':  'image/svg+xml',
  '.png':  'image/png',
  '.ico':  'image/x-icon',
};

const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'", // pages carry their own inline scripts
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src https://fonts.gstatic.com",
  "img-src 'self' data: https://*.googleusercontent.com",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "base-uri 'none'",
  "object-src 'none'",
].join('; ');

function securityHeaders(res) {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (SECURE_COOKIES) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
}

async function sendFile(res, relPath) {
  try {
    const body = await readFile(join(WEB, relPath));
    const ext = relPath.slice(relPath.lastIndexOf('.'));
    res.writeHead(200, { 'Content-Type': MIME[ext] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(body);
  } catch {
    notFound(res);
  }
}

const notFound = (res) => res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function redirect(res, to) {
  res.writeHead(302, { Location: to, 'Cache-Control': 'no-store' }).end();
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, 'Payload too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        resolve(body && typeof body === 'object' && !Array.isArray(body) ? body : {});
      } catch { reject(new HttpError(400, 'Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

const str = (v, max = 1000) => (typeof v === 'string' ? v.slice(0, max) : '');

function getCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) {
      try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* skip malformed */ }
    }
  }
  return out;
}

function addCookie(res, name, value, maxAgeS, path = '/') {
  const cookie = `${name}=${value}; HttpOnly; Path=${path}; SameSite=Lax; Max-Age=${maxAgeS}${SECURE_COOKIES ? '; Secure' : ''}`;
  res.setHeader('Set-Cookie', [].concat(res.getHeader('Set-Cookie') ?? [], cookie));
}

const setSessionCookie = (res, token) => addCookie(res, SESSION_COOKIE, token, SESSION_MAX_AGE_S);
const clearSessionCookie = (res) => addCookie(res, SESSION_COOKIE, '', 0);

const currentUser = (req) => getSessionUser(db, getCookies(req)[SESSION_COOKIE]);

function requireUser(req) {
  const user = currentUser(req);
  if (!user) throw new HttpError(401, 'Not signed in.');
  return user;
}

const reqMeta = (req) => ({ ip: req.socket.remoteAddress, userAgent: req.headers['user-agent'] });

function isAdmin(user) {
  if (ADMIN_EMAILS.size) return ADMIN_EMAILS.has(user.email);
  // no admins configured: the first account on this install owns it
  return db.prepare('SELECT id FROM users ORDER BY created_at, rowid LIMIT 1').get()?.id === user.id;
}

function publicUser(u) {
  return {
    id: u.id, email: u.email, name: u.name, avatar_url: u.avatar_url ?? null,
    has_password: hasPassword(u), google_linked: Boolean(u.google_sub),
    created_at: u.created_at, last_login_at: u.last_login_at ?? null, is_admin: isAdmin(u),
  };
}

function startSession(req, res, user) {
  setSessionCookie(res, createSession(db, user.id, reqMeta(req)));
  markLogin(db, user.id);
}

/* rate limits: fixed windows, in memory */
function limiter(max, windowMs) {
  const hits = new Map();
  return (key) => {
    const now = Date.now();
    const rec = hits.get(key) ?? { count: 0, since: now };
    if (now - rec.since > windowMs) { rec.count = 0; rec.since = now; }
    rec.count += 1;
    hits.set(key, rec);
    if (hits.size > 10_000) hits.clear(); // bound memory
    return rec.count > max;
  };
}
const authLimited = limiter(20, 10 * 60 * 1000);  // per IP
const chatLimited = limiter(30, 10 * 60 * 1000);  // per user
const chatsInFlight = new Set();                   // one Agent call per user at a time

function checkAuthRate(req) {
  if (authLimited(req.socket.remoteAddress)) {
    audit(db, req, { action: 'ratelimit.auth', outcome: 'denied' });
    throw new HttpError(429, 'Too many attempts. Try again in a few minutes.');
  }
}

/** Cross-site POSTs are refused: browsers always send Origin on fetch POSTs. */
function isCrossSite(req) {
  const origin = req.headers.origin;
  if (origin) return origin !== PUBLIC_URL && origin !== `http://${req.headers.host}`;
  const site = req.headers['sec-fetch-site'];
  return Boolean(site) && site !== 'same-origin' && site !== 'none';
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/* ---------------- auth handlers ---------------- */

async function handleSignup(req, res) {
  checkAuthRate(req);
  const body = await readBody(req);
  const email = str(body.email, 254).trim().toLowerCase();
  const name = str(body.name, 80).trim();
  const password = str(body.password, 200);

  const fail = (status, error, reason) => {
    audit(db, req, { action: 'auth.signup', outcome: 'fail', email, detail: { method: 'password', reason } });
    json(res, status, { error });
  };
  if (!EMAIL_RE.test(email)) return fail(400, 'Enter a valid email address.', 'invalid_email');
  if (!name) return fail(400, 'Name is required.', 'missing_name');
  const problem = passwordProblem(password, email);
  if (problem) return fail(400, problem, 'weak_password');
  if (findUserByEmail(db, email)) return fail(409, 'An account with that email already exists. Sign in instead.', 'exists');

  const user = createUser(db, { email, name, password });
  startSession(req, res, user);
  audit(db, req, { action: 'auth.signup', user, detail: { method: 'password' } });
  json(res, 201, { ok: true, user: publicUser(user) });
}

async function handleSignin(req, res) {
  checkAuthRate(req);
  const body = await readBody(req);
  const email = str(body.email, 254).trim().toLowerCase();
  const password = str(body.password, 200);

  if (isLockedOut(db, email)) {
    audit(db, req, { action: 'auth.signin', outcome: 'denied', email, detail: { method: 'password', reason: 'locked' } });
    return json(res, 429, {
      error: `Too many failed attempts for this account. Try again in ${LOCKOUT_MINUTES} minutes or reset your password.`,
    });
  }

  const user = findUserByEmail(db, email);
  const ok = user
    ? verifyPassword(user.pass_hash, password)
    : (verifyPassword(DUMMY_HASH, password), false);
  if (!ok) {
    const reason = !user ? 'no_account' : hasPassword(user) ? 'bad_password' : 'google_only';
    audit(db, req, { action: 'auth.signin', outcome: 'fail', user, email, detail: { method: 'password', reason } });
    return json(res, 401, { error: 'Wrong email or password.' });
  }

  startSession(req, res, user);
  audit(db, req, { action: 'auth.signin', user, detail: { method: 'password' } });
  json(res, 200, { ok: true, user: publicUser(user) });
}

async function handleForgot(req, res) {
  checkAuthRate(req);
  const email = str((await readBody(req)).email, 254).trim().toLowerCase();
  if (!EMAIL_RE.test(email)) return json(res, 400, { error: 'Enter a valid email address.' });

  const user = findUserByEmail(db, email);
  let devLink = null;
  if (user) {
    const link = `${PUBLIC_URL}/reset?token=${createPasswordReset(db, user.id)}`;
    if (MAIL_CONFIGURED) {
      // sendResetEmail(user.email, link)  ← provider call goes here
    } else {
      devLink = link; // dev mode: hand the link straight to the browser
      console.log(`\n[password reset] for ${user.email}\n  ${link}\n  (valid for 30 minutes, single use)\n`);
    }
  }
  audit(db, req, { action: 'password.forgot', user, email, detail: { issued: Boolean(user) } });
  // same response shape whether or not the account exists (no email enumeration)
  // (in dev mode the presence of resetLink does reveal it; acceptable locally)
  json(res, 200, {
    ok: true,
    message: 'If that email has an account, a reset link has been issued.',
    ...(devLink ? { resetLink: devLink } : {}),
  });
}

async function handleReset(req, res) {
  checkAuthRate(req);
  const body = await readBody(req);
  const password = str(body.password, 200);
  const problem = passwordProblem(password);
  if (problem) return json(res, 400, { error: problem });

  const userId = resetPassword(db, str(body.token, 200), password);
  if (!userId) {
    audit(db, req, { action: 'password.reset', outcome: 'fail', detail: { reason: 'invalid_token' } });
    return json(res, 400, { error: 'This reset link is invalid or has expired. Request a new one.' });
  }
  audit(db, req, { action: 'password.reset', user: getUserById(db, userId), detail: { sessions_revoked: 'all' } });
  json(res, 200, { ok: true });
}

function handleSignout(req, res) {
  const user = currentUser(req);
  destroySession(db, getCookies(req)[SESSION_COOKIE]);
  clearSessionCookie(res);
  if (user) audit(db, req, { action: 'auth.signout', user });
  json(res, 200, { ok: true });
}

/* ---------------- Google sign-in ---------------- */

function googleStart(req, res, url) {
  const mode = url.searchParams.get('mode') === 'link' ? 'link' : 'signin';
  if (!googleConfigured(GOOGLE)) {
    return redirect(res, mode === 'link' ? '/app/settings.html?google=not_configured#security' : '/signin?error=google_not_configured');
  }
  if (mode === 'link' && !currentUser(req)) return redirect(res, '/signin');
  const { url: googleUrl, cookieValue } = beginGoogleAuth(GOOGLE, mode);
  addCookie(res, OAUTH_COOKIE, cookieValue, OAUTH_COOKIE_MAX_AGE_S, '/auth/google');
  redirect(res, googleUrl);
}

async function googleCallback(req, res, url) {
  const cookieValue = getCookies(req)[OAUTH_COOKIE];
  const mode = cookieMode(cookieValue);
  addCookie(res, OAUTH_COOKIE, '', 0, '/auth/google'); // single use
  const back = (code) => redirect(res, mode === 'link'
    ? `/app/settings.html?google=${code}#security`
    : `/signin?error=google_${code}`);

  if (url.searchParams.get('error')) {
    audit(db, req, { action: 'auth.google', outcome: 'fail', user: currentUser(req), detail: { mode, reason: str(url.searchParams.get('error'), 60) } });
    return back('cancelled');
  }

  let id;
  try {
    id = await finishGoogleAuth(GOOGLE, {
      code: url.searchParams.get('code'), state: url.searchParams.get('state'), cookieValue,
    });
  } catch (err) {
    const reason = err instanceof GoogleAuthError ? err.code : 'error';
    if (!(err instanceof GoogleAuthError)) console.error('[google]', err);
    audit(db, req, { action: 'auth.google', outcome: 'fail', user: currentUser(req), detail: { mode, reason } });
    return back('failed');
  }

  // --- linking Google to the account that is already signed in ---
  if (mode === 'link') {
    const me = currentUser(req);
    if (!me) return redirect(res, '/signin');
    const owner = findUserByGoogleSub(db, id.sub);
    if (owner && owner.id !== me.id) {
      audit(db, req, { action: 'auth.google.link', outcome: 'fail', user: me, detail: { google_email: id.email, reason: 'linked_elsewhere' } });
      return back('taken');
    }
    linkGoogle(db, me.id, id);
    audit(db, req, { action: 'auth.google.link', user: me, detail: { google_email: id.email } });
    return back('linked');
  }

  // --- signing in ---
  let user = findUserByGoogleSub(db, id.sub);
  let notice = '';
  if (!user) {
    const byEmail = findUserByEmail(db, id.email);
    if (byEmail?.google_sub) {
      // the email belongs to an account already tied to a different Google identity
      audit(db, req, { action: 'auth.google', outcome: 'fail', email: id.email, detail: { reason: 'email_linked_elsewhere' } });
      return back('taken');
    }
    if (byEmail) {
      // Google just proved this person owns the email. memsim never verified it
      // at sign-up, so a password set on it may belong to someone who registered
      // the address first. Drop that password and every session it opened; the
      // owner can set a new password in Settings.
      const hadPassword = hasPassword(byEmail);
      linkGoogle(db, byEmail.id, id);
      if (hadPassword) {
        clearPassword(db, byEmail.id);
        revokeAllSessions(db, byEmail.id);
        notice = '?notice=password_cleared';
      }
      audit(db, req, { action: 'auth.google.link', user: byEmail, detail: { google_email: id.email, auto: true, password_cleared: hadPassword } });
      user = getUserById(db, byEmail.id);
    } else {
      user = createUser(db, { email: id.email, name: id.name, googleSub: id.sub, avatarUrl: id.picture });
      audit(db, req, { action: 'auth.signup', user, detail: { method: 'google' } });
    }
  }

  startSession(req, res, user);
  audit(db, req, { action: 'auth.google', user, detail: { mode } });
  redirect(res, `/app/${notice}`);
}

/* ---------------- account handlers ---------------- */

function handleMe(req, res) {
  json(res, 200, { ok: true, user: publicUser(requireUser(req)) });
}

async function handleProfile(req, res) {
  const user = requireUser(req);
  const name = str((await readBody(req)).name, 80).trim();
  if (!name) return json(res, 400, { error: 'Name is required.' });
  updateName(db, user.id, name);
  audit(db, req, { action: 'profile.update', user, detail: { field: 'name', from: user.name, to: name } });
  json(res, 200, { ok: true, user: publicUser(getUserById(db, user.id)) });
}

async function handlePassword(req, res) {
  checkAuthRate(req);
  const user = requireUser(req);
  const body = await readBody(req);
  const current = str(body.current, 200);
  const next = str(body.next, 200);
  const had = hasPassword(user);

  if (had && !verifyPassword(user.pass_hash, current)) {
    audit(db, req, { action: 'password.change', outcome: 'fail', user, detail: { reason: 'bad_current' } });
    return json(res, 400, { error: 'Your current password is incorrect.' });
  }
  const problem = passwordProblem(next, user.email);
  if (problem) return json(res, 400, { error: problem });

  setPassword(db, user.id, next);
  const signedOut = revokeOtherSessions(db, user.id, user.session_id);
  audit(db, req, { action: 'password.change', user, detail: { first_password: !had, other_sessions_revoked: signedOut } });
  json(res, 200, { ok: true, signedOut, user: publicUser(getUserById(db, user.id)) });
}

function handleSessions(req, res) {
  const user = requireUser(req);
  const sessions = listSessions(db, user.id).map((s) => ({ ...s, current: s.id === user.session_id }));
  json(res, 200, { ok: true, sessions });
}

async function handleRevokeSession(req, res) {
  const user = requireUser(req);
  const id = str((await readBody(req)).id, 64);
  if (id === user.session_id) return json(res, 400, { error: 'That is this device. Use Sign out instead.' });
  if (!revokeSession(db, user.id, id)) return json(res, 404, { error: 'Session not found.' });
  audit(db, req, { action: 'session.revoke', user, detail: { session_id: id } });
  json(res, 200, { ok: true });
}

function handleRevokeOthers(req, res) {
  const user = requireUser(req);
  const count = revokeOtherSessions(db, user.id, user.session_id);
  audit(db, req, { action: 'session.revoke_others', user, detail: { count } });
  json(res, 200, { ok: true, count });
}

function handleActivity(req, res) {
  const user = requireUser(req);
  json(res, 200, { ok: true, events: userActivity(db, user) });
}

function handleGoogleUnlink(req, res) {
  const user = requireUser(req);
  if (!user.google_sub) return json(res, 400, { error: 'Google is not linked.' });
  if (!hasPassword(user)) return json(res, 400, { error: 'Set a password first, so you can still sign in without Google.' });
  unlinkGoogle(db, user.id);
  audit(db, req, { action: 'auth.google.unlink', user });
  json(res, 200, { ok: true, user: publicUser(getUserById(db, user.id)) });
}

async function handleDeleteAccount(req, res) {
  checkAuthRate(req);
  const user = requireUser(req);
  const body = await readBody(req);
  const confirmed = hasPassword(user)
    ? verifyPassword(user.pass_hash, str(body.password, 200))
    : str(body.confirm, 254).trim().toLowerCase() === user.email;
  if (!confirmed) {
    audit(db, req, { action: 'account.delete', outcome: 'fail', user, detail: { reason: 'not_confirmed' } });
    return json(res, 400, { error: hasPassword(user) ? 'Your password is incorrect.' : 'Type your email address exactly to confirm.' });
  }
  audit(db, req, { action: 'account.delete', user, detail: { email: user.email } });
  deleteUser(db, user.id);
  clearSessionCookie(res);
  json(res, 200, { ok: true });
}

function handleAdminAudit(req, res, url) {
  const user = requireUser(req);
  if (!isAdmin(user)) {
    audit(db, req, { action: 'admin.audit', outcome: 'denied', user });
    throw new HttpError(403, 'Admins only.');
  }
  const q = url.searchParams;
  const before = Number.parseInt(q.get('before') ?? '', 10);
  const events = searchAudit(db, {
    action: str(q.get('action'), 60), email: str(q.get('email'), 254),
    outcome: ['ok', 'fail', 'denied'].includes(q.get('outcome')) ? q.get('outcome') : '',
    before: Number.isFinite(before) ? before : null,
  });
  json(res, 200, { ok: true, events });
}

/* ---------------- chat handlers ---------------- */

function handleListChats(req, res) {
  const user = requireUser(req);
  json(res, 200, { ok: true, chats: listChats(db, user.id) });
}

function handleGetChat(req, res, chatId) {
  const user = requireUser(req);
  const chat = getChat(db, user.id, chatId);
  if (!chat) return json(res, 404, { error: 'Chat not found.' });
  json(res, 200, { ok: true, chat, messages: getMessages(db, chat.id) });
}

function handleDeleteChat(req, res, chatId) {
  const user = requireUser(req);
  if (!deleteChat(db, user.id, chatId)) return json(res, 404, { error: 'Chat not found.' });
  audit(db, req, { action: 'chat.delete', user, detail: { chat_id: chatId } });
  json(res, 200, { ok: true });
}

async function handleChat(req, res) {
  const user = requireUser(req);
  const body = await readBody(req, 64 * 1024);
  const message = str(body.message, 8000).trim();
  if (!message) return json(res, 400, { error: 'Type a message first.' });

  const chatId = str(body.chatId, 64);
  let chat = chatId ? getChat(db, user.id, chatId) : null;
  if (chatId && !chat) return json(res, 404, { error: 'Chat not found.' });

  if (chatLimited(user.id)) {
    audit(db, req, { action: 'chat.message', outcome: 'denied', user, detail: { reason: 'rate_limit' } });
    return json(res, 429, { error: 'You are sending messages quickly. Wait a few minutes and try again.' });
  }
  if (chatsInFlight.has(user.id)) return json(res, 409, { error: 'The Memory Agent is still answering your last message.' });

  // history comes from the database, never from the browser
  const history = [
    ...(chat ? getMessages(db, chat.id, 40) : []),
    { role: 'user', text: message },
  ];

  chatsInFlight.add(user.id);
  const started = Date.now();
  try {
    const reply = await askMemoryAgent(history);
    chat ??= createChat(db, user.id, message);
    appendExchange(db, chat.id, message, reply);
    audit(db, req, {
      action: 'chat.message', user,
      detail: { chat_id: chat.id, chars_in: message.length, chars_out: reply.length, ms: Date.now() - started },
    });
    json(res, 200, { ok: true, chatId: chat.id, title: chat.title, reply });
  } catch (err) {
    console.error('[chat]', err.message);
    audit(db, req, {
      action: 'chat.message', outcome: 'fail', user,
      detail: { chat_id: chat?.id ?? null, error: err.message.slice(0, 300), ms: Date.now() - started },
    });
    json(res, 502, { error: 'The Memory Agent could not respond. Check that Claude Code is signed in on this machine, then try again.' });
  } finally {
    chatsInFlight.delete(user.id);
  }
}

/* ---------------- routing ---------------- */

// console files reachable under /app/ (auth required)
const APP_FILES = new Set(['index.html', 'simulator.html', 'chooser.html', 'settings.html', 'styles.css', 'app.js']);

const POST_ROUTES = {
  '/api/signup': handleSignup,
  '/api/signin': handleSignin,
  '/api/signout': handleSignout,
  '/api/forgot': handleForgot,
  '/api/reset': handleReset,
  '/api/account/profile': handleProfile,
  '/api/account/password': handlePassword,
  '/api/account/sessions/revoke': handleRevokeSession,
  '/api/account/sessions/revoke-others': handleRevokeOthers,
  '/api/account/google/unlink': handleGoogleUnlink,
  '/api/account/delete': handleDeleteAccount,
  '/api/chat': handleChat,
};

const GET_ROUTES = {
  '/api/config': (req, res) => json(res, 200, { google: googleConfigured(GOOGLE) }),
  '/api/me': handleMe,
  '/api/account/sessions': handleSessions,
  '/api/account/activity': handleActivity,
  '/api/chats': handleListChats,
  '/api/admin/audit': handleAdminAudit,
};

const CHAT_PATH = /^\/api\/chats\/([0-9a-f-]{36})(\/delete)?$/;

async function route(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname;

  /* ---- API ---- */
  if (path.startsWith('/api/')) {
    if (req.method === 'POST') {
      if (isCrossSite(req) || !(req.headers['content-type'] ?? '').startsWith('application/json')) {
        audit(db, req, { action: 'csrf.blocked', outcome: 'denied', detail: { path, origin: str(req.headers.origin, 200) } });
        throw new HttpError(403, 'Request refused.');
      }
      if (POST_ROUTES[path]) return await POST_ROUTES[path](req, res, url);
      const m = path.match(CHAT_PATH);
      if (m?.[2]) return handleDeleteChat(req, res, m[1]);
    }
    if (req.method === 'GET') {
      if (GET_ROUTES[path]) return await GET_ROUTES[path](req, res, url);
      const m = path.match(CHAT_PATH);
      if (m && !m[2]) return handleGetChat(req, res, m[1]);
    }
    return json(res, 404, { error: 'Unknown endpoint.' });
  }

  /* ---- Google ---- */
  if (path === '/auth/google') return googleStart(req, res, url);
  if (path === '/auth/google/callback') return await googleCallback(req, res, url);

  /* ---- public pages ---- */
  if (path === '/')        return sendFile(res, 'landing.html');
  if (path === '/signin')  return sendFile(res, 'signin.html');
  if (path === '/reset')   return sendFile(res, 'reset.html');
  if (path === '/brand.css') return sendFile(res, 'brand.css');
  if (path === '/icon.svg')  return sendFile(res, 'icon.svg');
  if (path === '/icons.svg') return sendFile(res, 'icons.svg');
  if (path === '/desktop.js') return sendFile(res, 'desktop.js');
  if (path === '/favicon.ico') return redirect(res, '/icon.svg');

  /* ---- console (auth-gated) ---- */
  if (path === '/app') return redirect(res, '/app/');
  if (path.startsWith('/app/')) {
    const file = path.slice('/app/'.length) || 'index.html';
    const user = currentUser(req);
    if (!user) {
      if (file.endsWith('.html')) audit(db, req, { action: 'app.view', outcome: 'denied', detail: { page: file.slice(0, 80) } });
      return redirect(res, '/signin');
    }
    if (!APP_FILES.has(file)) return notFound(res);
    if (file.endsWith('.html')) audit(db, req, { action: 'app.view', user, detail: { page: file } });
    return sendFile(res, file);
  }

  notFound(res);
}

const server = createServer(async (req, res) => {
  securityHeaders(res);
  try {
    await route(req, res);
  } catch (err) {
    if (res.headersSent) return res.end();
    if (err instanceof HttpError) return json(res, err.status, { error: err.message });
    console.error('[server]', err);
    json(res, 500, { error: 'Something went wrong on our side. Try again.' });
  }
});

server.listen(PORT, () => {
  console.log(`memsim running at ${PUBLIC_URL}`);
  console.log(`  /         landing`);
  console.log(`  /signin   sign in / create account`);
  console.log(`  /app/     console (requires sign-in)`);
  console.log(`  Google sign-in: ${googleConfigured(GOOGLE) ? 'on' : 'off (set GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET in .env)'}`);
});
