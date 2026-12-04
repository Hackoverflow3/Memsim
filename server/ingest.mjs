// Live traces from real memory stores: API tokens and the ingest API.
//
// A live adapter (adapters/*.mjs) authenticates with a personal API token
// ("Authorization: Bearer msk_..."), opens a run with producer "live", streams
// trace events into it in batches, and finishes it. Only the SHA-256 of a
// token is stored; the token itself is shown once, when it is created.

import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { TraceRecorder } from './memory/trace.mjs';

const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const TYPES = new Set(['turn', 'spawn', 'return', 'extract', 'write', 'read', 'truncate', 'session']);
export const LIMITS = { tokensPerUser: 10, eventsPerBatch: 1000, eventsPerRun: 50_000, payloadBytes: 20_000 };

export class IngestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/* ---------------- tokens ---------------- */

export function createToken(db, userId, name) {
  const count = db.prepare('SELECT COUNT(*) AS n FROM api_tokens WHERE user_id = ?').get(userId).n;
  if (count >= LIMITS.tokensPerUser) throw new IngestError(409, `You can have at most ${LIMITS.tokensPerUser} API tokens. Revoke one first.`);
  const token = `msk_${randomBytes(24).toString('base64url')}`;
  const id = randomUUID();
  db.prepare('INSERT INTO api_tokens (id, user_id, name, token_hash, prefix) VALUES (?, ?, ?, ?, ?)')
    .run(id, userId, name.slice(0, 60) || 'API token', sha256(token), token.slice(0, 10));
  return { id, token };
}

export function listTokens(db, userId) {
  return db.prepare('SELECT id, name, prefix, created_at, last_used_at FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC').all(userId);
}

export function revokeToken(db, userId, id) {
  return db.prepare('DELETE FROM api_tokens WHERE id = ? AND user_id = ?').run(id, userId).changes > 0;
}

/** The user behind a Bearer token, or null. Touches last_used_at at most once a minute. */
export function userForToken(db, header) {
  const m = String(header ?? '').match(/^Bearer\s+(msk_[A-Za-z0-9_-]{20,})$/);
  if (!m) return null;
  const row = db.prepare(`SELECT t.id AS token_id, t.last_used_at, u.* FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?`).get(sha256(m[1]));
  if (!row) return null;
  if (!row.last_used_at || Date.now() - Date.parse(row.last_used_at) > 60_000) {
    db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(new Date().toISOString(), row.token_id);
  }
  return row;
}

/* ---------------- live runs ---------------- */

export function startLiveRun(db, user, { name, architecture, scenario = null, meta = {} }) {
  const recorder = new TraceRecorder(db, {
    name: String(name ?? 'Live session').slice(0, 80), architecture: String(architecture ?? 'live').slice(0, 40),
    scenario: scenario ? String(scenario).slice(0, 80) : null, producer: 'live',
    meta: { ...(typeof meta === 'object' && meta ? meta : {}), source: 'live adapter' }, userId: user.id,
  });
  return recorder.runId;
}

function ownedLive(db, userId, runId) {
  const row = db.prepare("SELECT id, status FROM runs WHERE id = ? AND user_id = ? AND producer = 'live'").get(runId, userId);
  if (!row) throw new IngestError(404, 'Live run not found.');
  if (row.status !== 'running') throw new IngestError(409, 'This live run is already finished.');
  return row;
}

/** Appends a batch of events: [{ type, turn?, t?, payload }]. Returns how many were stored. */
export function appendEvents(db, userId, runId, events) {
  ownedLive(db, userId, runId);
  if (!Array.isArray(events) || !events.length) throw new IngestError(400, 'Send a non-empty "events" list.');
  if (events.length > LIMITS.eventsPerBatch) throw new IngestError(413, `At most ${LIMITS.eventsPerBatch} events per batch.`);
  const { n, next } = db.prepare('SELECT COUNT(*) AS n, COALESCE(MAX(seq) + 1, 0) AS next FROM events WHERE run_id = ?').get(runId);
  if (n + events.length > LIMITS.eventsPerRun) throw new IngestError(413, `A live run holds at most ${LIMITS.eventsPerRun} events.`);
  for (const e of events) {
    if (!TYPES.has(e?.type)) throw new IngestError(400, `Unknown event type: ${String(e?.type).slice(0, 40)}`);
    if (e.payload != null && (typeof e.payload !== 'object' || JSON.stringify(e.payload).length > LIMITS.payloadBytes)) throw new IngestError(400, 'Each event payload must be an object under 20 KB.');
    if (e.turn != null && !Number.isInteger(e.turn)) throw new IngestError(400, 'turn must be a whole number.');
  }
  const insert = db.prepare('INSERT INTO events (run_id, seq, t, turn, type, payload) VALUES (?, ?, ?, ?, ?, ?)');
  db.exec('BEGIN');
  try {
    events.forEach((e, i) => insert.run(runId, next + i, typeof e.t === 'number' ? e.t : e.turn ?? null, e.turn ?? null, e.type, JSON.stringify(e.payload ?? {})));
    db.exec('COMMIT');
  } catch (err) { db.exec('ROLLBACK'); throw err; }
  return events.length;
}

export function finishLiveRun(db, userId, runId, { status = 'complete', meta = {} } = {}) {
  ownedLive(db, userId, runId);
  const s = status === 'error' ? 'error' : 'complete';
  db.prepare('UPDATE runs SET status = ?, meta = json_patch(meta, ?) WHERE id = ?').run(s, JSON.stringify(typeof meta === 'object' && meta ? meta : {}), runId);
  return s;
}
