// Tests for the tiered-files, Graphiti, Cognee, A-MEM and Hybrid simulations,
// the shared runner (switch mid-run) and the registry. Stub LLM, offline.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TraceRecorder } from './trace.mjs';
import { TieredFilesMemory } from './tiered-files.mjs';
import { GraphitiMemory } from './graphiti.mjs';
import { CogneeMemory } from './cognee.mjs';
import { AMemMemory } from './amem.mjs';
import { HybridMemory } from './hybrid.mjs';
import { runScenario } from './simulate.mjs';
import { listArchitectures } from './registry.mjs';

/** Stub LLM: a queue of replies (objects or functions of the prompt), in call order. */
function stub(replies) {
  const calls = [];
  const llm = async ({ system, prompt }) => {
    calls.push({ system, prompt });
    let next = replies.shift();
    if (next === undefined) throw new Error(`unexpected LLM call: ${system.slice(0, 60)}`);
    if (typeof next === 'function') next = next(prompt, system);
    return JSON.stringify(next);
  };
  return { llm, calls };
}
const trace = () => new TraceRecorder(null, { name: 't', architecture: 'test' });
const ACME = { user_id: 'acme' };
const GLOBEX = { user_id: 'globex' };
const ex = (u, a = 'ok') => [{ role: 'user', text: u }, { role: 'assistant', text: a }];
const LEX = { embedder: 'lexical' };

/* ---------------------------------------------------------------- tiered files */

test('tiered files: MEMORY.md is injected every turn and truncated past its cap', async () => {
  const t = trace();
  const long = (n) => `Fact number ${n} about the Acme migration with enough words to take up room in the core file.`;
  const { llm } = stub([{ core: [long(1), long(2)], log: ['Kickoff call happened'] }, { core: [long(3), long(4)], log: [] }]);
  const mem = new TieredFilesMemory({ llm, trace: t, options: { ...LEX, coreCap: 300, distillEvery: 99 } });
  await mem.add(ex('a'), { scope: ACME, turn: 2 });
  await mem.add(ex('b'), { scope: ACME, turn: 4 });
  const hits = await mem.search('unrelated question', { scope: ACME, turn: 5 });

  assert.ok(hits.every((h) => h.target === 'MEMORY.md'), 'core is loaded regardless of the query');
  assert.ok(hits.length < 4, 'lines past the cap are not injected');
  const cut = t.events.find((e) => e.type === 'truncate');
  assert.equal(cut.payload.tier, 'MEMORY.md');
  assert.ok(cut.payload.dropped.length >= 1 && cut.payload.over_by > 0);
});

test('tiered files: session logs are read on demand; distill rewrites the core', async () => {
  const t = trace();
  const { llm, calls } = stub([
    { core: ['Acme migration deadline is November 20.'], log: ['Postgres 16 is the target database.'] },
    { core: ['Sam owns the Acme migration.'], log: [] },
    { core: ['Acme: migration due November 20, owner Sam.'] },
  ]);
  const mem = new TieredFilesMemory({ llm, trace: t, options: { ...LEX, coreCap: 90, distillEvery: 2, distillAt: 0.5 } });
  await mem.add(ex('deadline + db'), { scope: ACME, turn: 2 });
  await mem.add(ex('owner'), { scope: ACME, turn: 4 });
  assert.match(calls[2].system, /compact/);
  assert.ok(t.events.some((e) => e.type === 'write' && e.payload.op === 'distill'));
  assert.deepEqual(mem.getAll(ACME).filter((m) => m.target === 'MEMORY.md').map((m) => m.text), ['Acme: migration due November 20, owner Sam.']);

  const hits = await mem.search('Which Postgres database version is the target?', { scope: ACME, turn: 5 });
  assert.ok(hits.some((h) => h.target === 'memory/s1.md' && /Postgres 16/.test(h.text)));
});

test('tiered files: run_id is not a file boundary, so a group chat loads the private core', async () => {
  const { llm } = stub([{ core: ['Priya has medical leave from December 3.'], log: [] }]);
  const mem = new TieredFilesMemory({ llm, trace: trace(), options: LEX });
  await mem.add(ex('private'), { scope: { user_id: 'priya' }, turn: 2 });
  const hits = await mem.search('standup', { scope: { user_id: 'priya', run_id: 'team' }, turn: 3 });
  assert.match(hits[0].text, /medical leave/);
});

/* ---------------------------------------------------------------- graphiti */

test('graphiti: contradicted edges expire (kept, not deleted) and new edges wait out the ingestion lag', async () => {
  const t = trace();
  const { llm, calls } = stub([
    { entities: ['Acme', 'Starter plan'], edges: [{ source: 'Acme', relation: 'on_plan', target: 'Starter plan', fact: 'Acme is on the Starter plan.' }] },
    { entities: ['Acme', 'Pro plan'], edges: [{ source: 'Acme', relation: 'on_plan', target: 'Pro plan', fact: 'Acme is on the Pro plan.' }], invalidate: ['0'] },
  ]);
  const mem = new GraphitiMemory({ llm, trace: t, options: { ...LEX, lag: 1 } });
  await mem.add(ex('starter'), { scope: ACME, turn: 2 });

  const early = await mem.search('Which plan is Acme on?', { scope: ACME, turn: 2 });
  assert.equal(early.length, 0, 'not searchable in the same turn');
  assert.equal(t.events.at(-1).payload.pending_edges, 1);

  await mem.add(ex('upgraded to pro'), { scope: ACME, turn: 4 });
  assert.match(calls[1].prompt, /"id":"0"/);
  const expired = t.events.find((e) => e.type === 'write' && e.payload.op === 'expire');
  assert.equal(expired.payload.invalid_at, 4);
  assert.equal(mem.edges.length, 2, 'the old edge stays in the graph');

  const hits = await mem.search('Which plan is Acme on?', { scope: ACME, turn: 5 });
  assert.deepEqual(hits.map((h) => h.text), ['Acme is on the Pro plan.']);
});

/* ---------------------------------------------------------------- cognee */

test('cognee: chunks plus triplets, shared by every agent and chat of the user', async () => {
  const { llm } = stub([{ triplets: [{ subject: 'Billing', relation: 'targets', object: 'sandbox account', fact: 'Billing runs target the sandbox account.' }] }]);
  const mem = new CogneeMemory({ llm, trace: trace(), options: LEX });
  await mem.add(ex('billing target is sandbox'), { scope: { user_id: 'acme', agent_id: 'billing' }, turn: 2 });

  const fromDeploy = await mem.search('What does billing target?', { scope: { user_id: 'acme', agent_id: 'deploy' }, turn: 3 });
  assert.ok(fromDeploy.some((h) => /sandbox/.test(h.text)), 'another agent of the same user sees it');
  const otherUser = await mem.search('What does billing target?', { scope: GLOBEX, turn: 4 });
  assert.equal(otherUser.length, 0);
  assert.ok(fromDeploy.some((h) => h.target === 'chunks') && fromDeploy.some((h) => h.edge));
});

/* ---------------------------------------------------------------- a-mem */

test('a-mem: notes link and evolve, and there is no scoping', async () => {
  const t = trace();
  const { llm } = stub([
    { note: { content: 'Acme migration is due November 20.', keywords: ['acme'], tags: ['deadline'], context: 'Acme project timeline' } },
    { note: { content: 'Acme migration deadline moved to November 27.', keywords: ['acme'], tags: ['deadline'], context: 'Timeline change' }, links: ['0'], evolve: [{ id: '0', context: 'Superseded: the deadline moved to November 27', tags: ['deadline', 'outdated'] }] },
  ]);
  const mem = new AMemMemory({ llm, trace: t, options: LEX });
  await mem.add(ex('due Nov 20'), { scope: ACME, turn: 2 });
  await mem.add(ex('moved to Nov 27'), { scope: ACME, turn: 4 });

  const evolved = t.events.find((e) => e.type === 'write' && e.payload.op === 'update');
  assert.equal(evolved.payload.reason, 'memory evolution');
  assert.deepEqual([...mem.notes[0].links], ['n2']);

  const leaked = await mem.search('When is the Acme migration deadline?', { scope: GLOBEX, turn: 5 });
  assert.ok(leaked.length > 0, 'another user gets Acme notes: no scoping model');
  assert.deepEqual(leaked[0].owner, ACME);
});

/* ---------------------------------------------------------------- hybrid */

test('hybrid: one call files facts into core and index; strict scopes keep chats apart', async () => {
  const { llm, calls } = stub([
    { core: ['Priya owns billing.'], facts: ['Priya has medical leave from December 3.'] },
    { core: [], facts: ['The billing demo is on Friday at 3pm.'] },
  ]);
  const mem = new HybridMemory({ llm, trace: trace(), options: LEX });
  await mem.add(ex('private'), { scope: { user_id: 'priya' }, turn: 2 });
  await mem.add(ex('demo friday'), { scope: { user_id: 'priya', run_id: 'team' }, turn: 4 });
  assert.equal(calls.length, 2, 'one LLM call per exchange');

  const group = await mem.search('Does Priya have medical leave?', { scope: { user_id: 'priya', run_id: 'team' }, turn: 5 });
  assert.ok(!group.some((h) => /medical leave/.test(h.text)), 'private facts stay out of the group chat');
  const dm = await mem.search('When is the billing demo on Friday?', { scope: { user_id: 'priya' }, turn: 6 });
  assert.ok(dm.some((h) => /Friday/.test(h.text)), 'group facts are visible back in the private chat');
  assert.ok(dm.some((h) => h.target === 'MEMORY.md'), 'core is always loaded');
});

/* ---------------------------------------------------------------- runner + registry */

test('registry lists all six architectures', () => {
  assert.deepEqual(listArchitectures().map((a) => a.id).sort(), ['a-mem', 'cognee', 'graphiti', 'hybrid', 'mem0', 'tiered-files']);
});

test('switch mid-run hands the store to another architecture and replays from the same state', async () => {
  const { llm } = stub([
    { memory: [{ id: '0', text: 'Acme migration is due November 20.', attributed_to: 'user' }] }, // mem0 v3 add
    { core: [], facts: [] },                                                                     // hybrid add after the switch
  ]);
  const scenario = {
    id: 'switch', name: 'switch', scope: ACME,
    turns: [
      { role: 'user', text: 'Our migration is due November 20.' }, { role: 'assistant', text: 'Noted.' },
      { role: 'user', text: 'When is the migration due?', expect: ['November 20'] }, { role: 'assistant', text: 'November 20.' },
    ],
  };
  const { events, summary } = await runScenario({ db: null, llm, scenario, options: { architecture: 'mem0', ...LEX, switch: { at: 3, to: 'hybrid' } } });
  const sw = events.find((e) => e.type === 'session' && e.payload.kind === 'switch');
  assert.deepEqual([sw.turn, sw.payload.from, sw.payload.to, sw.payload.items], [3, 'mem0', 'hybrid', 1]);
  assert.ok(events.some((e) => e.type === 'write' && e.payload.reason === 'handover' && e.payload.architecture === 'hybrid'));
  assert.deepEqual(summary.score, { passed: 1, total: 1 }, 'the handed-over fact is recalled by the new architecture');
  assert.equal(summary.llm_calls, 2);
});

test('every architecture completes the same small scenario through the runner', async () => {
  const replies = {
    'tiered-files': [{ core: ['Acme deadline is November 20.'], log: [] }, { core: [], log: [] }],
    mem0: [{ memory: [{ id: '0', text: 'Acme deadline is November 20.' }] }, { memory: [] }],
    graphiti: [{ edges: [{ source: 'Acme', relation: 'due', target: 'November 20', fact: 'Acme deadline is November 20.' }] }, { edges: [] }],
    cognee: [{ triplets: [{ subject: 'Acme', relation: 'due', object: 'November 20', fact: 'Acme deadline is November 20.' }] }, { triplets: [] }],
    'a-mem': [{ note: { content: 'Acme deadline is November 20.', keywords: [], tags: [], context: '' } }, { note: null }],
    hybrid: [{ core: [], facts: ['Acme deadline is November 20.'] }, { core: [], facts: [] }],
  };
  for (const [architecture, rs] of Object.entries(replies)) {
    const { llm } = stub(rs);
    const scenario = {
      id: 'x', name: 'x', scope: ACME,
      turns: [
        { role: 'user', text: 'Acme deadline is November 20.' }, { role: 'assistant', text: 'Noted.' },
        { session: 'new', scope: ACME },
        { role: 'user', text: 'What is the Acme deadline November date?', expect: ['November 20'] }, { role: 'assistant', text: 'November 20.' },
      ],
    };
    const { summary } = await runScenario({ db: null, llm, scenario, options: { architecture, ...LEX } });
    assert.equal(summary.score.passed, 1, `${architecture} should recall the deadline (graphiti: after its 1-turn lag)`);
  }
});
