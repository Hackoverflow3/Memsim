// Proves the DB works end to end: writes a tiny sample trace, reads it back.
// Uses a throwaway in-memory DB so it never touches your real memsim.db.
//   Run:  node db/smoke-test.mjs

import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const schema = readFileSync(join(here, 'schema.sql'), 'utf8');

const db = new DatabaseSync(':memory:');
db.exec(schema);

// --- write a sample run + a few trace events (mirrors the doc's event log) ---
const runId = 'run_demo_0001';
db.prepare(
  `INSERT INTO runs (id, name, producer, architecture, scenario)
   VALUES (?, ?, ?, ?, ?)`
).run(runId, 'Cold handoff - tiered files', 'simulator', 'tiered-files', 'cold-handoff');

const insertEvent = db.prepare(
  `INSERT INTO events (run_id, seq, t, turn, type, payload)
   VALUES (?, ?, ?, ?, ?, ?)`
);

const events = [
  { t: 12.0, turn: 12, type: 'turn',     payload: { role: 'user', tokens: 48, text: 'deadline is Nov 20' } },
  { t: 12.1, turn: 12, type: 'extract',  payload: { facts: ['deadline = Nov 20'] } },
  { t: 12.2, turn: 12, type: 'write',    payload: { target: 'memory/11-11.md', delta_lines: 3 } },
  { t: 12.4, turn: 12, type: 'truncate', payload: { over_cap_chars: 1104, reason: 'context over cap' } },
  { t: 31.0, turn: 31, type: 'read',     payload: { query: 'deadline', facts: [], hit: false } },
];

events.forEach((e, i) =>
  insertEvent.run(runId, i, e.t, e.turn, e.type, JSON.stringify(e.payload))
);

// --- read it back ---
const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(runId);
const rows = db
  .prepare('SELECT seq, t, turn, type, payload FROM events WHERE run_id = ? ORDER BY seq')
  .all(runId);

console.log('RUN:', run.name, `(${run.producer}/${run.architecture})`);
console.log('TRACE:');
for (const r of rows) {
  console.log(`  t${r.t}  #${r.turn}  ${r.type.padEnd(8)}  ${r.payload}`);
}

// a tiny query like a real view would do: did "deadline" ever read back as a hit?
const reads = rows.filter((r) => r.type === 'read').map((r) => JSON.parse(r.payload));
const recalled = reads.some((p) => p.hit);
console.log(`\nfact "deadline" recalled when needed? ${recalled ? 'YES' : 'NO (lost)'}`);

console.log(`\nsmoke test passed: ${rows.length} events written and read back.`);
db.close();BM
