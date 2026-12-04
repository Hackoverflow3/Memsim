// memsim auth: users, sessions, password hashing, schema migrations.
// Real auth with zero dependencies: node:sqlite + node:crypto.
//
//  - Passwords: scrypt (N=16384, r=8, p=1), per-user 16-byte salt,
//    constant-time comparison. Stored as scrypt$N$r$p$salt$hash (base64).
//    Google-only accounts store NO_PASSWORD, which never verifies.
//  - Sessions: 32 random bytes; only the SHA-256 of the token is stored,
//    so a leaked DB can't be replayed as a cookie. Each session also has a
//    public id (for listing / revoking) that is useless as a credential.

import { DatabaseSync } from 'node:sqlite';
import {
  randomBytes, randomUUID, scryptSync, timingSafeEqual, createHash,
} from 'node:crypto';

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const NO_PASSWORD = '!';                          // locked, like /etc/shadow

const now = () => new Date().toISOString();

/* ---------------- schema ---------------- */

// Each entry upgrades the DB by one version (PRAGMA user_version).
const MIGRATIONS = [
  // v1: original auth tables
  `
    CREATE TABLE IF NOT EXISTS users (
      id         TEXT PRIMARY KEY,
      email      TEXT NOT NULL UNIQUE COLLATE NOCASE,
      name       TEXT NOT NULL,
      pass_hash  TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions (user_id);

    CREATE TABLE IF NOT EXISTS password_resets (
      token_hash TEXT PRIMARY KEY,
      user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      expires_at INTEGER NOT NULL,
      used_at    TEXT
    );
  `,
  // v2: Google sign-in, session devices, audit trail, saved chats
  `
    ALTER TABLE users ADD COLUMN google_sub    TEXT;
    ALTER TABLE users ADD COLUMN avatar_url    TEXT;
    ALTER TABLE users ADD COLUMN last_login_at TEXT;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google ON users (google_sub);

    ALTER TABLE sessions ADD COLUMN id           TEXT;
    ALTER TABLE sessions ADD COLUMN ip           TEXT;
    ALTER TABLE sessions ADD COLUMN user_agent   TEXT;
    ALTER TABLE sessions ADD COLUMN last_seen_at TEXT;
    UPDATE sessions SET id = lower(hex(randomblob(16))) WHERE id IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_id ON sessions (id);

    -- Append-only trail of everything that happens. No FK on user_id:
    -- the trail must outlive deleted accounts.
    CREATE TABLE IF NOT EXISTS audit_log (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      user_id    TEXT,
      email      TEXT COLLATE NOCASE,
      action     TEXT NOT NULL,
      outcome    TEXT NOT NULL CHECK (outcome IN ('ok','fail','denied')),
      ip         TEXT,
      user_agent TEXT,
      detail     TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail))
    );
    CREATE INDEX IF NOT EXISTS idx_audit_user   ON audit_log (user_id, id);
    CREATE INDEX IF NOT EXISTS idx_audit_email  ON audit_log (email, action, id);
    CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_log (action, id);
    CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit_log
      BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit_log
      BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;

    CREATE TABLE IF NOT EXISTS chats (
      id         TEXT PRIMARY KEY,
      user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title      TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE INDEX IF NOT EXISTS idx_chats_user ON chats (user_id, updated_at);

    CREATE TABLE IF NOT EXISTS chat_messages (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id    TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      role       TEXT NOT NULL CHECK (role IN ('user','agent')),
      text       TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE INDEX IF NOT EXISTS idx_chat_messages ON chat_messages (chat_id, id);
  `,
  // v3: simulation runs belong to the user who started them
  // (the runs table itself comes from db/schema.sql, applied first by the server)
  `
    ALTER TABLE runs ADD COLUMN user_id TEXT;
    CREATE INDEX IF NOT EXISTS idx_runs_user ON runs (user_id, created_at);
  `,
  // v4: API tokens for live adapters (only the SHA-256 of a token is stored)
  `
    CREATE TABLE IF NOT EXISTS api_tokens (
      id           TEXT PRIMARY KEY,
      user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name         TEXT NOT NULL,
      token_hash   TEXT NOT NULL UNIQUE,
      prefix       TEXT NOT NULL,
      created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      last_used_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_api_tokens_user ON api_tokens (user_id);
  `,
  // v5: remove runs left behind by accounts deleted before deleteUser cleaned them up
  // (CLI runs have no owner, user_id NULL, and are kept)
  `
    DELETE FROM runs WHERE user_id IS NOT NULL AND user_id NOT IN (SELECT id FROM users);
  `,
];

export function openAuthDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
  let version = db.prepare('PRAGMA user_version').get().user_version;
  for (; version < MIGRATIONS.length; version++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[version]);
      db.exec(`PRAGMA user_version = ${version + 1}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  return db;
}

/* ---------------- passwords ---------------- */

export function hashPassword(password) {
  const salt = randomBytes(16);
  const { N, r, p, keylen } = SCRYPT;
  const key = scryptSync(password, salt, keylen, { N, r, p });
  return ['scrypt', N, r, p, salt.toString('base64'), key.toString('base64')].join('$');
}

export function verifyPassword(stored, password) {
  try {
    const [algo, N, r, p, saltB64, keyB64] = stored.split('$');
    if (algo !== 'scrypt') return false;
    const salt = Buffer.from(saltB64, 'base64');
    const expected = Buffer.from(keyB64, 'base64');
    const actual = scryptSync(password, salt, expected.length, { N: +N, r: +r, p: +p });
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/** Returns an error message, or null if the password is acceptable. */
export function passwordProblem(password, email = '') {
  if (typeof password !== 'string' || password.length < 8) return 'Password must be at least 8 characters.';
  if (password.length > 128) return 'Password must be at most 128 characters.';
  if (email && password.toLowerCase() === email.trim().toLowerCase()) return "Password can't be your email address.";
  return null;
}

/* ---------------- users ---------------- */

export function createUser(db, { email, name, password = null, googleSub = null, avatarUrl = null }) {
  const id = randomUUID();
  const clean = { email: email.trim().toLowerCase(), name: name.trim().slice(0, 80) };
  db.prepare(`INSERT INTO users (id, email, name, pass_hash, google_sub, avatar_url)
              VALUES (?, ?, ?, ?, ?, ?)`)
    .run(id, clean.email, clean.name, password ? hashPassword(password) : NO_PASSWORD, googleSub, avatarUrl);
  return getUserById(db, id);
}

export function findUserByEmail(db, email) {
  return db.prepare('SELECT * FROM users WHERE email = ?').get(email.trim().toLowerCase());
}

export function findUserByGoogleSub(db, sub) {
  return db.prepare('SELECT * FROM users WHERE google_sub = ?').get(sub);
}

export function getUserById(db, id) {
  return db.prepare('SELECT * FROM users WHERE id = ?').get(id);
}

export const hasPassword = (user) => user.pass_hash.startsWith('scrypt$');

export function linkGoogle(db, userId, { sub, picture }) {
  db.prepare('UPDATE users SET google_sub = ?, avatar_url = COALESCE(avatar_url, ?) WHERE id = ?')
    .run(sub, picture, userId);
}

export function unlinkGoogle(db, userId) {
  db.prepare('UPDATE users SET google_sub = NULL WHERE id = ?').run(userId);
}

export function updateName(db, userId, name) {
  db.prepare('UPDATE users SET name = ? WHERE id = ?').run(name.trim().slice(0, 80), userId);
}

export function setPassword(db, userId, password) {
  db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?').run(hashPassword(password), userId);
}

export function clearPassword(db, userId) {
  db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?').run(NO_PASSWORD, userId);
}

export function markLogin(db, userId) {
  db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(now(), userId);
}

export function deleteUser(db, userId) {
  // runs.user_id was added by ALTER TABLE, so it has no foreign key: delete runs (and their events) explicitly
  db.prepare('DELETE FROM runs WHERE user_id = ?').run(userId);
  db.prepare('DELETE FROM users WHERE id = ?').run(userId); // sessions, resets, chats, api tokens cascade
}

/* ---------------- sessions ---------------- */

const sha256 = (s) => createHash('sha256').update(s).digest('hex');

export function createSession(db, userId, { ip = null, userAgent = null } = {}) {
  const token = randomBytes(32).toString('base64url');
  db.prepare(`INSERT INTO sessions (token_hash, user_id, expires_at, id, ip, user_agent, last_seen_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(sha256(token), userId, Date.now() + SESSION_TTL_MS,
      randomBytes(16).toString('hex'), ip, userAgent?.slice(0, 300) ?? null, now());
  return token;
}

/** The signed-in user plus `session_id`, or null. Refreshes last_seen_at at most once a minute. */
export function getSessionUser(db, token) {
  if (!token) return null;
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now()); // prune
  const row = db.prepare(`
    SELECT u.*, s.id AS session_id, s.last_seen_at AS session_seen
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.expires_at >= ?
  `).get(sha256(token), Date.now());
  if (!row) return null;
  if (!row.session_seen || Date.now() - Date.parse(row.session_seen) > 60_000) {
    db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(now(), row.session_id);
  }
  return row;
}

export function destroySession(db, token) {
  if (!token) return;
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
}

export function listSessions(db, userId) {
  return db.prepare(`
    SELECT id, created_at, last_seen_at, ip, user_agent, expires_at
    FROM sessions WHERE user_id = ? AND expires_at >= ? ORDER BY last_seen_at DESC
  `).all(userId, Date.now());
}

/** Returns true if a session was removed. Scoped to the owner, so ids can't be used across accounts. */
export function revokeSession(db, userId, sessionId) {
  return db.prepare('DELETE FROM sessions WHERE id = ? AND user_id = ?').run(sessionId, userId).changes > 0;
}

export function revokeOtherSessions(db, userId, keepSessionId) {
  return db.prepare('DELETE FROM sessions WHERE user_id = ? AND id != ?').run(userId, keepSessionId).changes;
}

export function revokeAllSessions(db, userId) {
  return db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId).changes;
}

export const SESSION_COOKIE = 'memsim_session';
export const SESSION_MAX_AGE_S = SESSION_TTL_MS / 1000;

/* ---------------- password resets ---------------- */

const RESET_TTL_MS = 30 * 60 * 1000; // 30 minutes

export function createPasswordReset(db, userId) {
  const token = randomBytes(32).toString('base64url');
  // one active reset per user; a new request invalidates the previous link
  db.prepare('DELETE FROM password_resets WHERE user_id = ?').run(userId);
  db.prepare('INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
    .run(sha256(token), userId, Date.now() + RESET_TTL_MS);
  return token;
}

function getResetUserId(db, token) {
  if (!token) return null;
  db.prepare('DELETE FROM password_resets WHERE expires_at < ? AND used_at IS NULL').run(Date.now()); // prune
  const row = db.prepare(`
    SELECT user_id FROM password_resets
    WHERE token_hash = ? AND used_at IS NULL AND expires_at >= ?
  `).get(sha256(token), Date.now());
  return row?.user_id ?? null;
}

/** Sets a new password from a valid reset token. Burns the token and signs
 *  the user out of every existing session. Returns the user id, or null. */
export function resetPassword(db, token, newPassword) {
  const userId = getResetUserId(db, token);
  if (!userId) return null;
  setPassword(db, userId, newPassword);
  db.prepare(`UPDATE password_resets SET used_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE token_hash = ?`)
    .run(sha256(token));
  revokeAllSessions(db, userId);
  return userId;
}
