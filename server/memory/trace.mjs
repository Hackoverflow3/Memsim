// memsim trace recorder: writes one run and its ordered events into the
// runs / events tables from db/schema.sql. Every memory architecture records
// through this, so the views downstream read one format.
//
// Event time `t` is turn.step: the 2nd event of turn 12 is t = 12.2, matching
// the event log style "t12.2 write memory/11-11.md +3".

import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const SCHEMA = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'db', 'schema.sql');

/** Opens (or creates) a trace database. Pass ':memory:' for a throwaway one. */
export function openTraceDb(path) {
  const db = new DatabaseSync(path);
  db.exec(readFileSync(SCHEMA, 'utf8'));
  return db;
}

export class TraceRecorder {
  /**
   * db: an open trace database, or null to keep the trace in memory only.
   * producer: 'simulator' | 'live' | 'import'
   * onEvent: optional callback run after each event is recorded (live logging)
   * userId: owner of the run (needs the user_id column the server's migrations add)
   */
  constructor(db, { name, architecture, scenario = null, producer = 'simulator', meta = {}, onEvent = null, userId = null }) {
    this.db = db;
    this.onEvent = onEvent;
    this.runId = randomUUID();
    this.events = [];
    this.seq = 0;
    this.steps = new Map(); // turn -> events emitted in that turn so far
    const values = [this.runId, name, producer, architecture, scenario, JSON.stringify(meta)];
    db?.prepare(`INSERT INTO runs (id, name, producer, architecture, scenario, status, meta${userId ? ', user_id' : ''})
                 VALUES (?, ?, ?, ?, ?, 'running', ?${userId ? ', ?' : ''})`)
      .run(...values, ...(userId ? [userId] : []));
  }

  /** Records one event. type: turn | spawn | return | extract | write | read | truncate | session */
  emit(type, turn, payload = {}) {
    const step = (this.steps.get(turn) ?? 0) + 1;
    this.steps.set(turn, step);
    const t = turn == null ? null : Math.round((turn + Math.min(step, 9) / 10) * 10) / 10;
    const event = { seq: this.seq++, t, turn, type, payload };
    this.events.push(event);
    this.db?.prepare('INSERT INTO events (run_id, seq, t, turn, type, payload) VALUES (?, ?, ?, ?, ?, ?)')
      .run(this.runId, event.seq, t, turn, type, JSON.stringify(payload));
    this.onEvent?.(event);
    return event;
  }

  /** Marks the run finished. status: 'complete' | 'error' */
  finish(status = 'complete', meta = null) {
    // merge, so details stored at the start (e.g. an imported transcript's turns) survive
    if (meta) this.db?.prepare('UPDATE runs SET meta = json_patch(meta, ?) WHERE id = ?').run(JSON.stringify(meta), this.runId);
    this.db?.prepare('UPDATE runs SET status = ? WHERE id = ?').run(status, this.runId);
  }
}

/** Reads a stored run and its events back, payloads parsed. */
export function readTrace(db, runId) {
  const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(runId);
  if (!run) return null;
  const events = db.prepare('SELECT seq, t, turn, type, payload FROM events WHERE run_id = ? ORDER BY seq')
    .all(runId)
    .map((e) => ({ ...e, payload: JSON.parse(e.payload) }));
  return { run: { ...run, meta: JSON.parse(run.meta) }, events };
}

/** One readable line per event, for logs and the CLI. */
export function formatEvent(e) {
  const p = e.payload;
  const t = e.t == null ? '' : `t${e.t}`;
  switch (e.type) {
    case 'turn': return `${t} turn     ${p.role}: ${p.text}`;
    case 'session': return `${t} session  ${p.kind}${p.scope ? ' ' + JSON.stringify(p.scope) : ''}`;
    case 'extract': return `${t} extract  ${p.facts.length} fact(s)${p.facts.length ? ': ' + p.facts.join(' | ') : ''}`;
    case 'write': return `${t} write    ${p.op.toUpperCase()} ${p.memory_id}: ${p.text}${p.old_text ? `  (was: ${p.old_text})` : ''}`;
    case 'read': return `${t} read     "${p.query}" -> ${p.hits.length} hit(s), ~${p.tokens} tokens${p.hits.length ? ': ' + p.hits.map((h) => `${h.id} ${h.score}`).join(', ') : ''}`;
    case 'truncate': return `${t} truncate over cap by ${p.over_by} tokens (cap ${p.cap}); dropped ${p.dropped.map((d) => (d.kind === 'turn' ? `turn ${d.turn}` : `memory ${d.id}`)).join(', ')}`;
    case 'spawn': return `${t} spawn    -> ${p.child}${p.prompt ? `: ${p.prompt}` : ''}`;
    case 'return': return `${t} return   <- ${p.child}: ${p.facts_learned.join(' | ') || '(nothing learned)'}`;
    default: return `${t} ${e.type.padEnd(8)} ${JSON.stringify(p)}`;
  }
}
