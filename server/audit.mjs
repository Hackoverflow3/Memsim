// memsim audit trail: one append-only row per thing that happens.
// The table itself refuses UPDATE and DELETE (see the v2 migration in auth.mjs).

const LOCKOUT_WINDOW_MS = 15 * 60 * 1000;
const LOCKOUT_MAX_FAILS = 5;

function clientIp(req) {
  return req?.socket?.remoteAddress ?? null;
}

/**
 * Record one event.
 *   action   dotted name, e.g. 'auth.signin', 'chat.message', 'session.revoke'
 *   outcome  'ok' | 'fail' | 'denied'
 *   user     the acting user row, if known
 *   email    for events about an email with no known user (e.g. failed sign-in)
 *   detail   small JSON-able object; never put passwords or tokens in here
 */
export function audit(db, req, { action, outcome = 'ok', user = null, email = null, detail = {} }) {
  try {
    db.prepare(`
      INSERT INTO audit_log (user_id, email, action, outcome, ip, user_agent, detail)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      user?.id ?? null,
      (user?.email ?? email)?.trim().toLowerCase() || null,
      action,
      outcome,
      clientIp(req),
      req?.headers?.['user-agent']?.slice(0, 300) ?? null,
      JSON.stringify(detail),
    );
  } catch (err) {
    // auditing must never take a request down with it
    console.error('[audit] failed to record', action, err.message);
  }
}

/** True when this email has too many failed sign-ins since its last success. */
export function isLockedOut(db, email) {
  const since = new Date(Date.now() - LOCKOUT_WINDOW_MS).toISOString();
  const row = db.prepare(`
    SELECT COUNT(*) AS fails FROM audit_log
    WHERE email = ? AND action = 'auth.signin' AND outcome = 'fail' AND at >= ?
      AND id > COALESCE((
        SELECT MAX(id) FROM audit_log
        WHERE email = ? AND outcome = 'ok'
          AND action IN ('auth.signin', 'auth.google', 'password.reset')
      ), 0)
  `).get(email.trim().toLowerCase(), since, email.trim().toLowerCase());
  return row.fails >= LOCKOUT_MAX_FAILS;
}

export const LOCKOUT_MINUTES = LOCKOUT_WINDOW_MS / 60_000;

const parse = (rows) => rows.map((r) => ({ ...r, detail: JSON.parse(r.detail) }));

/** A user's own activity: everything they did, plus failed attempts on their email. */
export function userActivity(db, user, limit = 100) {
  return parse(db.prepare(`
    SELECT id, at, action, outcome, ip, user_agent, detail FROM audit_log
    WHERE user_id = ? OR email = ?
    ORDER BY id DESC LIMIT ?
  `).all(user.id, user.email, limit));
}

/** Whole-system trail for admins, newest first, with optional filters and keyset paging. */
export function searchAudit(db, { action = '', email = '', outcome = '', before = null, limit = 100 } = {}) {
  return parse(db.prepare(`
    SELECT * FROM audit_log
    WHERE (? = '' OR action LIKE ? || '%')
      AND (? = '' OR email LIKE '%' || ? || '%')
      AND (? = '' OR outcome = ?)
      AND (? IS NULL OR id < ?)
    ORDER BY id DESC LIMIT ?
  `).all(action, action, email, email, outcome, outcome, before, before, Math.min(limit, 500)));
}
