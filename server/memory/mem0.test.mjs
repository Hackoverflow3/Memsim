// Tests for Mem0 (simulated v2 / v3, and the real-library adapter) and the
// scenario runner. The LLM is a stub with scripted replies, so these run
// offline and deterministically.   node --test server/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { Mem0Memory, extractEntities } from './mem0.mjs';
import { TraceRecorder, openTraceDb, readTrace } from './trace.mjs';
import { simulateMem0 } from './simulate.mjs';
import { embedLexical, cosine, tokens, semanticEmbedder } from './embed.mjs';

/**
 * Stub LLM. Answers by prompt kind from scripted queues:
 *   additive (v3)  -> { memory: [...] }    extract (v2) -> { facts: [...] }    decide (v2) -> { memory: [...] }
 * A queue entry may be a function of the prompt.
 */
function stubLlm({ additive = [], extracts = [], decisions = [] } = {}) {
  const calls = [];
  const llm = async ({ system, prompt }) => {
    const kind = system.includes('Memory Extractor') ? 'additive' : system.includes('extract durable facts') ? 'extract' : 'decide';
    calls.push({ kind, system, prompt });
    const queue = { additive, extract: extracts, decide: decisions }[kind];
    let next = queue.shift();
    if (next === undefined) throw new Error(`unexpected ${kind} call`);
    if (typeof next === 'function') next = next(prompt);
    const body = kind === 'extract' ? { facts: next } : { memory: next };
    return '```json\n' + JSON.stringify(body) + '\n```';
  };
  return { llm, calls };
}

const ACME = { user_id: 'acme' };
const GLOBEX = { user_id: 'globex' };
const exchange = (u, a) => [{ role: 'user', text: u }, { role: 'assistant', text: a }];
const mems = (...texts) => texts.map((text, i) => ({ id: String(i), text, attributed_to: 'user' }));

function setup(script, options = {}) {
  const { llm, calls } = stubLlm(script);
  const trace = new TraceRecorder(null, { name: 'test', architecture: 'mem0' });
  return { mem: new Mem0Memory({ llm, trace, options: { embedder: 'lexical', ...options } }), trace, calls };
}

/* ---------------------------------------------------------------- embeddings */

test('lexical embedding: shared words score higher than unrelated text', () => {
  const plan = embedLexical('Acme is on the Starter plan');
  assert.ok(cosine(plan, embedLexical('Acme upgraded to the Pro plan')) > cosine(plan, embedLexical('Sam owns the migration')));
  assert.deepEqual(tokens('The plans are Starters'), ['plan', 'starter']);
});

test('semantic embedding matches by meaning, not shared words', async () => {
  const [q, deadline, plan] = await semanticEmbedder.embed([
    'Remind me, when is our migration deadline?',
    "Acme's data migration must be completed by November 20.",
    'Globex is on the Enterprise plan.',
  ]);
  assert.equal(q.length, 384);
  assert.ok(cosine(q, deadline) > 0.5, `deadline similarity ${cosine(q, deadline)}`);
  assert.ok(cosine(q, deadline) > cosine(q, plan) + 0.3);
});

test('entity extraction finds names, identifiers and quoted terms', () => {
  const found = extractEntities('Priya from Acme set the "blue rollout" for PROJ-12 by November 20.').map((e) => e.toLowerCase());
  for (const e of ['priya', 'acme', 'blue rollout', 'proj-12', 'november 20']) assert.ok(found.includes(e), `missing ${e} in ${found}`);
  assert.ok(!found.includes('the'));
});

/* ---------------------------------------------------------------- v3 (additive) */

test('v3: one extraction call, new memories ADDed, exact duplicates dropped', async () => {
  const { mem, trace, calls } = setup({
    additive: [
      mems('Acme is on the Starter plan.', 'Acme migration is due November 20.'),
      mems('Acme is on the Starter plan.', 'Acme upgraded to the Pro plan.'),
    ],
  });
  await mem.add(exchange('Starter, due Nov 20', 'Noted'), { scope: ACME, turn: 2 });
  const ops = await mem.add(exchange('We upgraded to Pro', 'Noted'), { scope: ACME, turn: 4 });

  assert.deepEqual(calls.map((c) => c.kind), ['additive', 'additive']);
  assert.deepEqual(ops.map((o) => [o.op, o.text]), [['add', 'Acme upgraded to the Pro plan.']]);
  assert.equal(mem.memories.size, 3, 'v3 never updates or deletes: the Starter memory stays');
  const extract = trace.events.filter((e) => e.type === 'extract').at(-1);
  assert.equal(extract.payload.duplicates, 1);
  assert.equal(extract.payload.existing_shown, 2);
});

test('v3: existing memories are shown under temporary ids and links resolve to real ids', async () => {
  const { mem, calls } = setup({
    additive: [
      mems('Sam owns the Acme migration.'),
      () => [{ id: '0', text: 'Priya replaced Sam as the Acme migration contact.', attributed_to: 'user', linked_memory_ids: ['0', '9'] }],
    ],
  });
  await mem.add(exchange('Sam owns it', 'ok'), { scope: ACME, turn: 2 });
  const [op] = await mem.add(exchange('Sam left, send updates to Priya', 'ok'), { scope: ACME, turn: 4 });

  assert.match(calls[1].prompt, /"id":"0"/);
  assert.doesNotMatch(calls[1].prompt, /m1/);
  assert.deepEqual(op.linked_to, ['m1'], 'unknown id "9" is ignored');
  assert.ok(op.entities.includes('Priya') && op.entities.includes('Sam'));
});

test('v3: hybrid search adds BM25 and entity boost to the semantic score', async () => {
  const { mem, trace } = setup({ additive: [mems('Priya at Acme owns the billing migration.', 'The office coffee machine is broken.')] });
  await mem.add(exchange('x', 'y'), { scope: ACME, turn: 2 });
  const hits = await mem.search('Who owns the migration, Priya?', { scope: ACME, turn: 3 });

  assert.equal(hits[0].text, 'Priya at Acme owns the billing migration.');
  assert.ok(hits[0].parts.bm25 > 0 && hits[0].parts.entity > 0, JSON.stringify(hits[0].parts));
  assert.ok(hits[0].score <= 1);
  assert.equal(trace.events.at(-1).type, 'read');
});

/* ---------------------------------------------------------------- v2 (add / update / delete) */

test('v2: first add with an empty store ADDs without a decide call', async () => {
  const { mem, trace, calls } = setup({ extracts: [['Acme is on the Starter plan.', 'Migration is due November 20.']] }, { algorithm: 'v2' });
  const ops = await mem.add(exchange('We are on Starter, due Nov 20', 'Noted'), { scope: ACME, turn: 2 });

  assert.deepEqual(ops.map((o) => [o.op, o.memory_id]), [['add', 'm1'], ['add', 'm2']]);
  assert.deepEqual(calls.map((c) => c.kind), ['extract']);
  assert.deepEqual(trace.events.map((e) => [e.type, e.t]), [['extract', 2.1], ['write', 2.2], ['write', 2.3]]);
});

test('v2: UPDATE keeps the id and records the old text; DELETE removes the memory', async () => {
  const { mem, calls } = setup({
    extracts: [['Acme is on the Starter plan.', 'Sam owns the migration.'], ['Acme upgraded to the Pro plan.', 'Sam has left the company.']],
    decisions: [[
      { id: '0', text: 'Acme is on the Pro plan.', event: 'UPDATE', old_memory: 'Acme is on the Starter plan.' },
      { id: '1', text: 'Sam owns the migration.', event: 'DELETE' },
    ]],
  }, { algorithm: 'v2' });
  await mem.add(exchange('Starter, Sam owns it', 'ok'), { scope: ACME, turn: 2 });
  const ops = await mem.add(exchange('Upgraded to Pro; Sam left', 'ok'), { scope: ACME, turn: 4 });

  assert.doesNotMatch(calls.find((c) => c.kind === 'decide').prompt, /m1|m2/);
  assert.deepEqual(ops, [
    { op: 'update', memory_id: 'm1', text: 'Acme is on the Pro plan.', old_text: 'Acme is on the Starter plan.' },
    { op: 'delete', memory_id: 'm2', text: 'Sam owns the migration.' },
  ]);
  assert.deepEqual(mem.getAll(ACME).map((m) => [m.id, m.text, m.updated_turn]), [['m1', 'Acme is on the Pro plan.', 4]]);
});

test('v2: an UPDATE aimed at an unknown id becomes an ADD, and NONE changes nothing', async () => {
  const { mem } = setup({
    extracts: [['Acme is on the Starter plan.'], ['Acme plan is Starter.', 'Acme has 40 seats.']],
    decisions: [[
      { id: '0', text: 'Acme is on the Starter plan.', event: 'NONE' },
      { id: '7', text: 'Acme has 40 seats.', event: 'UPDATE', old_memory: 'made up' },
    ]],
  }, { algorithm: 'v2' });
  await mem.add(exchange('Starter', 'ok'), { scope: ACME, turn: 2 });
  const ops = await mem.add(exchange('Starter, 40 seats', 'ok'), { scope: ACME, turn: 4 });
  assert.deepEqual(ops.map((o) => [o.op, o.memory_id]), [['add', 'm2']]);
});

/* ---------------------------------------------------------------- scopes */

for (const algorithm of ['v2', 'v3']) {
  test(`${algorithm}: scopes isolate customers in recall and in what the LLM sees`, async () => {
    const script = algorithm === 'v2'
      ? { extracts: [['Acme migration is due November 20.'], ['Globex migration is due December 1.']] }
      : { additive: [mems('Acme migration is due November 20.'), mems('Globex migration is due December 1.')] };
    const { mem, calls } = setup(script, { algorithm });
    await mem.add(exchange('Due Nov 20', 'ok'), { scope: ACME, turn: 2 });
    await mem.add(exchange('Due Dec 1', 'ok'), { scope: GLOBEX, turn: 4 });

    assert.ok(calls.every((c) => !(c.prompt.includes('Globex') && c.prompt.includes('Acme migration'))), 'no cross-customer memory in any prompt');
    const hits = await mem.search('When is the migration due?', { scope: GLOBEX, turn: 5 });
    assert.deepEqual(hits.map((h) => h.text), ['Globex migration is due December 1.']);
  });
}

test('a scope is required', async () => {
  const { mem } = setup({});
  await assert.rejects(mem.add(exchange('x', 'y'), {}), /needs a scope/);
  await assert.rejects(mem.search('x', { scope: {} }), /needs a scope/);
});

/* ---------------------------------------------------------------- scenario runner */

test('runner: records a complete run with checks scored against what the agent can see', async () => {
  const db = openTraceDb(':memory:');
  const { llm } = stubLlm({ additive: [mems('Acme is on the Starter plan.'), []] });
  const scenario = {
    id: 'mini', name: 'mini', scope: ACME,
    turns: [
      { session: 'new', scope: ACME },
      { role: 'user', text: 'We are on Starter.' }, { role: 'assistant', text: 'Noted.' },
      { session: 'new', scope: ACME },
      { role: 'user', text: 'Which Starter plan details do you have?', expect: ['Starter plan'], forbid: ['Enterprise'] },
      { role: 'assistant', text: 'Starter.' },
    ],
  };
  const { runId, summary } = await simulateMem0({ db, llm, scenario, options: { embedder: 'lexical' } });
  const { run, events } = readTrace(db, runId);

  assert.equal(run.status, 'complete');
  assert.deepEqual(events.map((e) => e.seq), events.map((_, i) => i));
  assert.deepEqual(events.map((e) => e.type), ['session', 'turn', 'read', 'turn', 'extract', 'write', 'session', 'turn', 'read', 'turn', 'extract']);
  assert.deepEqual(summary.score, { passed: 2, total: 2 });
  assert.equal(summary.checks[0].source, 'memory', 'after a new session the fact can only come from memory');
  assert.ok(events.find((e) => e.type === 'read' && e.turn === 3).payload.context.memory > 0);
});

test('runner: a small budget truncates the oldest turns first and records it', async () => {
  const { llm } = stubLlm({ additive: [[], [], []] });
  const long = 'x'.repeat(200); // 50 tokens
  const scenario = {
    // at turn 3: system 20 + turns 1 and 2 (50 each) + the question (4) = 124 > cap 100
    id: 'budget', name: 'budget', scope: ACME, budget: { cap: 100, system: 20 },
    turns: [
      { role: 'user', text: long }, { role: 'assistant', text: long },
      { role: 'user', text: 'short question?' }, { role: 'assistant', text: 'ok' },
    ],
  };
  const { events, summary } = await simulateMem0({ db: null, llm, scenario, options: { embedder: 'lexical' } });
  const cut = events.find((e) => e.type === 'truncate');
  assert.equal(cut.turn, 3);
  assert.deepEqual(cut.payload.dropped.map((d) => [d.kind, d.turn]), [['turn', 1]]);
  assert.ok(cut.payload.after <= 100);
  assert.equal(summary.truncations, 1);
});

test('runner: a spawned sub-agent starts blind and its return is remembered by the orchestrator', async () => {
  const { llm, calls } = stubLlm({ additive: [mems('Acme migration is due November 20.'), [], mems('Research found Postgres 16 is supported.'), []] });
  const scenario = {
    id: 'spawn', name: 'spawn', scope: ACME,
    turns: [
      { role: 'user', text: 'Deadline is November 20.' }, { role: 'assistant', text: 'Noted.' },
      { spawn: 'researcher', prompt: 'Check database support.', scope: { user_id: 'acme', agent_id: 'researcher' } },
      { role: 'user', text: 'When is the deadline?', expect: ['November 20'] },
      { role: 'assistant', text: 'Postgres 16 works.' },
      { return: 'researcher', facts_learned: ['Postgres 16 is supported'] },
      { role: 'user', text: 'Which Postgres version works?', expect: ['Postgres 16'] },
      { role: 'assistant', text: '16.' },
    ],
  };
  const { events, summary } = await simulateMem0({ db: null, llm, scenario, options: { embedder: 'lexical' } });
  assert.deepEqual(summary.checks.map((c) => c.pass), [false, true], 'the child is blind to the orchestrator\'s memory; the orchestrator recalls the return');
  assert.ok(events.some((e) => e.type === 'spawn') && events.some((e) => e.type === 'return'));
  assert.ok(calls.some((c) => c.prompt.includes('Sub-agent researcher reported back')));
});

test('a failing LLM marks the run as error', async () => {
  const db = openTraceDb(':memory:');
  const scenario = { id: 'bad', name: 'bad', scope: ACME, turns: [{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'hello' }] };
  await assert.rejects(simulateMem0({ db, llm: async () => 'not json at all', scenario, options: { embedder: 'lexical' } }), /Expected JSON/);
  assert.equal(db.prepare('SELECT status FROM runs').get().status, 'error');
});

test('every scenario file is valid and runnable in shape', () => {
  const dir = new URL('../../scenarios/', import.meta.url);
  const files = readdirSync(dir).filter((f) => f.endsWith('.json'));
  assert.ok(files.length >= 8, `expected the 7 planned scenarios plus the support one, found ${files.length}`);
  for (const f of files) {
    const s = JSON.parse(readFileSync(new URL(f, dir), 'utf8'));
    assert.ok(s.id && s.name && s.description && Array.isArray(s.turns), f);
    assert.ok(s.turns.some((t) => t.expect || t.forbid) || s.checks, `${f} has no ground-truth checks`);
    for (const t of s.turns) assert.ok(t.role || t.session || t.spawn || t.return, `${f}: unknown step ${JSON.stringify(t)}`);
  }
});

/* ---------------------------------------------------------------- real library adapter */

test('real mem0ai library: add and search through the adapter, recorded as a trace', { timeout: 120_000 }, async () => {
  const { RealMem0Memory } = await import('./mem0-real.mjs');
  const llm = async () => JSON.stringify({ memory: [{ id: '0', text: 'Acme data migration must be completed by November 20, 2026.', attributed_to: 'user' }] });
  const trace = new TraceRecorder(null, { name: 'real', architecture: 'mem0' });
  const mem = await RealMem0Memory.create({ llm, trace });

  const ops = await mem.add(exchange('Our migration is due November 20', 'Noted'), { scope: ACME, turn: 2 });
  assert.equal(ops.length, 1);
  assert.equal(ops[0].op, 'add');
  const hits = await mem.search('when is our migration deadline?', { scope: ACME, turn: 3 });
  assert.equal(hits[0]?.text, 'Acme data migration must be completed by November 20, 2026.');
  assert.deepEqual(await mem.search('when is our migration deadline?', { scope: GLOBEX, turn: 4 }), [], 'other customers see nothing');
  assert.deepEqual(trace.events.map((e) => e.type), ['extract', 'write', 'read', 'read']);
  assert.equal(mem.llmCalls, 1);
});
