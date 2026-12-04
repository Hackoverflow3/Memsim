// Simulation runs for the console: list scenarios, start a run in the
// background, read and delete a user's runs. Runs belong to the user who
// started them; every read is scoped by user_id.
//
// A run makes live Claude calls on this machine's subscription, so a user may
// have one run going at a time and the server runs at most two at once.

import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { askClaude } from './llm.mjs';
import { runScenario, ENGINES } from './memory/simulate.mjs';
import { TraceRecorder, readTrace } from './memory/trace.mjs';
import { ARCHITECTURES, listArchitectures } from './memory/registry.mjs';

export { listArchitectures };

const SCENARIO_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'scenarios');
const MAX_ACTIVE = 2;
const active = new Map(); // userId -> runId

export class RunError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function loadScenarios() {
  const out = new Map();
  for (const f of readdirSync(SCENARIO_DIR).filter((f) => f.endsWith('.json'))) {
    const s = JSON.parse(readFileSync(join(SCENARIO_DIR, f), 'utf8'));
    out.set(s.id, s);
  }
  return out;
}

export function listScenarios() {
  return [...loadScenarios().values()].map((s) => ({
    id: s.id, name: s.name, description: s.description,
    turns: s.turns.filter((t) => t.role).length,
    checks: s.turns.reduce((n, t) => n + (t.expect?.length ?? 0) + (t.forbid?.length ?? 0), 0) + (s.checks ? 1 : 0),
    budget: s.budget ?? null,
  })).sort((a, b) => a.name.localeCompare(b.name));
}

/** Console runs left "running" by a previous server process can never finish.
 *  (CLI runs have no owner and may be running in another process: left alone.) */
export function markInterrupted(db) {
  return db.prepare(`UPDATE runs SET status = 'error', meta = json_set(meta, '$.error', 'Interrupted: the server restarted during the run.')
                     WHERE status = 'running' AND user_id IS NOT NULL AND producer != 'live'`).run().changes;
}

export function parseOptions(input) {
  const architecture = input.architecture ?? 'mem0';
  if (!ARCHITECTURES[architecture]) throw new RunError(400, 'Unknown architecture.');
  const engine = input.engine ?? 'simulated';
  if (!ENGINES.includes(engine)) throw new RunError(400, 'Unknown engine.');
  if (engine === 'real' && architecture !== 'mem0') throw new RunError(400, 'Only Mem0 has a real-library engine.');
  const algorithm = input.algorithm ?? 'v3';
  if (!['v2', 'v3'].includes(algorithm)) throw new RunError(400, 'Unknown Mem0 algorithm.');
  const embedder = input.embedder ?? 'semantic';
  if (!['semantic', 'lexical'].includes(embedder)) throw new RunError(400, 'Unknown embedder.');
  const options = { architecture, engine, embedder: engine === 'real' ? 'semantic' : embedder };
  if (architecture === 'mem0') options.algorithm = engine === 'real' ? 'real' : algorithm;
  if (input.switchTo) {
    const at = Number(input.switchAt);
    if (!ARCHITECTURES[input.switchTo]) throw new RunError(400, 'Unknown architecture to switch to.');
    if (!Number.isInteger(at) || at < 2) throw new RunError(400, 'Switch turn must be a whole number of 2 or more.');
    options.switch = { at, to: String(input.switchTo) };
  }
  if (input.cap != null && input.cap !== '') {
    const cap = Number(input.cap);
    if (!Number.isInteger(cap) || cap < 100 || cap > 200_000) throw new RunError(400, 'Context budget must be a whole number of tokens between 100 and 200,000.');
    options.budget = { cap };
  }
  return options;
}

/**
 * Starts a run and returns its id immediately; the run continues in the
 * background. onFinish(error | null, summary) is called when it ends.
 */
export function startRun(db, user, input, onFinish = () => {}) {
  // a scenario id from scenarios/, or an inline scenario (imported transcript, re-run of a trace)
  const scenario = input.inlineScenario ?? loadScenarios().get(String(input.scenario ?? ''));
  if (!scenario) throw new RunError(404, 'Unknown scenario.');
  const options = parseOptions(input);
  if (active.has(user.id) && db.prepare('SELECT status FROM runs WHERE id = ?').get(active.get(user.id))?.status === 'running') {
    throw new RunError(409, 'You already have a simulation running. Wait for it to finish.');
  }
  if (active.size >= MAX_ACTIVE) throw new RunError(429, 'The simulator is busy with other runs. Try again in a minute.');

  const recorder = new TraceRecorder(db, {
    name: input.name ?? scenario.name, architecture: options.architecture, scenario: scenario.id ?? null,
    producer: input.producer ?? 'simulator', meta: { options, ...(input.inlineScenario ? { scenario_source: input.source ?? 'inline', turns: scenario.turns } : {}) }, userId: user.id,
  });
  active.set(user.id, recorder.runId);
  runScenario({ db, llm: askClaude, scenario, options, recorder })
    .then(({ summary }) => onFinish(null, summary))
    .catch((err) => onFinish(err, null))
    .finally(() => active.delete(user.id));
  return { runId: recorder.runId, scenario: scenario.id, options };
}

const summaryOf = (row) => {
  const meta = JSON.parse(row.meta);
  return {
    id: row.id, name: row.name, scenario: row.scenario, architecture: row.architecture, status: row.status, created_at: row.created_at,
    engine: meta.options?.engine ?? meta.engine ?? 'simulated', algorithm: meta.options?.algorithm ?? null, producer: row.producer,
    switched: meta.switched ?? null,
    score: meta.score ?? null, memories: meta.memories ?? null, llm_calls: meta.llm_calls ?? null,
    truncations: meta.truncations ?? null, error: meta.error ?? null,
  };
};

export function listRuns(db, userId, limit = 50) {
  return db.prepare('SELECT * FROM runs WHERE user_id = ? ORDER BY created_at DESC LIMIT ?').all(userId, limit).map(summaryOf);
}

export function getRun(db, userId, runId) {
  const row = db.prepare('SELECT * FROM runs WHERE id = ? AND user_id = ?').get(runId, userId);
  if (!row) return null;
  const trace = readTrace(db, runId);
  return { run: { ...summaryOf(row), meta: trace.run.meta }, events: trace.events };
}

/** The scenario a run played: its scenario file, or the turns stored with an imported / inline run. */
export function scenarioOfRun(db, userId, runId) {
  const row = db.prepare('SELECT * FROM runs WHERE id = ? AND user_id = ?').get(runId, userId);
  if (!row) throw new RunError(404, 'Run not found.');
  const meta = JSON.parse(row.meta);
  if (Array.isArray(meta.turns)) return { id: row.scenario, name: row.name, scope: meta.turns.find((t) => t.scope)?.scope ?? null, turns: meta.turns };
  const file = row.scenario && loadScenarios().get(row.scenario);
  if (file) return file;
  const turns = [];
  for (const e of db.prepare("SELECT type, payload FROM events WHERE run_id = ? AND type IN ('turn', 'session') ORDER BY seq").all(runId)) {
    const p = JSON.parse(e.payload);
    if (e.type === 'session' && p.kind !== 'switch') turns.push({ session: 'new', ...(p.scope ? { scope: p.scope } : {}) });
    if (e.type === 'turn' && (p.role === 'user' || p.role === 'assistant') && typeof p.text === 'string') turns.push({ role: p.role, text: p.text, ...(p.scope ? { scope: p.scope } : {}) });
  }
  const firstScope = turns.find((t) => t.scope)?.scope;
  if (turns.some((t) => t.role === 'user') && firstScope) return { id: row.scenario, name: row.name, scope: firstScope, turns };
  throw new RunError(409, "This run's conversation isn't stored (its turns need text and a scope), so it can't be re-run.");
}

/** Stores an uploaded trace file ({ run, events }) as a new run owned by the user. */
export function importTrace(db, userId, file) {
  const run = file?.run, events = file?.events;
  if (!run || !Array.isArray(events)) throw new RunError(400, 'A trace file has "run" and "events".');
  if (events.length > 20000) throw new RunError(413, 'That trace is too large (20,000 events at most).');
  const TYPES = new Set(['turn', 'spawn', 'return', 'extract', 'write', 'read', 'truncate', 'session']);
  for (const e of events) if (!TYPES.has(e?.type) || typeof e.payload !== 'object') throw new RunError(400, `Unknown or malformed event: ${JSON.stringify(e).slice(0, 80)}`);
  const recorder = new TraceRecorder(db, {
    name: String(run.name ?? 'Uploaded trace').slice(0, 80), architecture: String(run.architecture ?? 'unknown').slice(0, 40),
    scenario: run.scenario ? String(run.scenario).slice(0, 80) : null, producer: 'import',
    meta: { ...(run.meta ?? {}), source: 'uploaded trace' }, userId,
  });
  db.exec('BEGIN');
  try {
    for (const e of events) {
      recorder.steps.set(e.turn, (recorder.steps.get(e.turn) ?? 0)); // keep the file's own t values
      db.prepare('INSERT INTO events (run_id, seq, t, turn, type, payload) VALUES (?, ?, ?, ?, ?, ?)')
        .run(recorder.runId, recorder.seq++, e.t ?? null, e.turn ?? null, e.type, JSON.stringify(e.payload));
    }
    db.exec('COMMIT');
  } catch (err) { db.exec('ROLLBACK'); throw err; }
  recorder.finish(run.status === 'error' ? 'error' : 'complete', { ...(run.meta ?? {}), source: 'uploaded trace' });
  return recorder.runId;
}

export function deleteRun(db, userId, runId) {
  const row = db.prepare('SELECT status FROM runs WHERE id = ? AND user_id = ?').get(runId, userId);
  if (!row) throw new RunError(404, 'Run not found.');
  if (row.status === 'running') throw new RunError(409, 'This run is still going. Delete it once it finishes.');
  db.prepare('DELETE FROM runs WHERE id = ?').run(runId); // events cascade
}
