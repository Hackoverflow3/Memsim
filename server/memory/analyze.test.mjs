// Tests for the views (summary, lifecycle, leakage, budget, diff) and contracts,
// on hand-built traces.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runSummary, factLifecycle, leakage, budgetSeries, diffRuns, classifyRead } from './analyze.mjs';
import { parseContracts, checkContracts, EXAMPLE_CONTRACTS } from './contracts.mjs';

let seq = 0;
const ev = (type, turn, payload, t = turn + 0.1) => ({ seq: seq++, t, turn, type, payload });
const ctx = (total, memory, cap = null) => ({ system: 100, memory, conversation: total - 100 - memory, total, cap });

function trace({ checks = [], extra = [] } = {}) {
  seq = 0;
  const events = [
    ev('session', 0, { kind: 'new', scope: { user_id: 'acme' } }),
    ev('turn', 1, { role: 'user', text: 'Our deadline is November 20 and Sam owns it.', tokens: 12 }),
    ev('read', 1, { query: 'q', scope: { user_id: 'acme' }, hits: [], tokens: 0, context: ctx(120, 0) }),
    ev('turn', 2, { role: 'assistant', text: 'Noted.', tokens: 2 }),
    ev('extract', 2, { facts: ['Acme deadline is November 20.', 'Sam owns the migration.'] }),
    ev('write', 2, { op: 'add', memory_id: 'm1', text: 'Acme deadline is November 20.', scope: { user_id: 'acme' }, target: 'MEMORY.md' }, 2.2),
    ev('write', 2, { op: 'add', memory_id: 'm2', text: 'Priya has medical leave.', scope: { user_id: 'priya' } }, 2.3),
    ev('session', 2, { kind: 'new', scope: { user_id: 'acme', run_id: 'team' } }),
    ev('turn', 3, { role: 'user', text: 'When is the deadline?', tokens: 5 }),
    ev('read', 3, { query: 'When is the deadline?', scope: { user_id: 'acme', run_id: 'team' }, hits: [{ id: 'm1', text: 'Acme deadline is November 20.', score: 0.8, target: 'MEMORY.md' }, { id: 'm2', text: 'Priya has medical leave.', score: 0.3 }], tokens: 14, context: ctx(30000, 14, 25000) }),
    ev('truncate', 3, { unit: 'tokens', cap: 25000, before: 30000, after: 25000, over_by: 5000, dropped: [{ kind: 'turn', turn: 1, tokens: 12 }], reason: 'context over cap' }, 3.3),
    ...extra,
  ];
  return { run: { id: 'r', name: 'test', scenario: 's', architecture: 'mem0', meta: { checks, memories: 2, llm_calls: 3 } }, events };
}

test('leak rules: other user and private-into-group are leaks; another agent is a crossover', () => {
  assert.equal(classifyRead({ user_id: 'a' }, { user_id: 'b' }), 'leak');
  assert.equal(classifyRead({ user_id: 'a' }, { user_id: 'a', run_id: 'team' }), 'leak');
  assert.equal(classifyRead({ user_id: 'a', run_id: 'team' }, { user_id: 'a' }), null, 'group facts may be read back in the private chat');
  assert.equal(classifyRead({ user_id: 'a', agent_id: 'billing' }, { user_id: 'a', agent_id: 'deploy' }), 'crossover');
  assert.equal(classifyRead({ user_id: 'a' }, { user_id: 'a' }), null);
});

test('leakage map: cells per scope and memory, incidents with turns', () => {
  const l = leakage(trace());
  assert.equal(l.leaks, 2, 'both reads at turn 3 happen inside a group chat; m2 is also another user');
  assert.deepEqual(l.scopes, ['user_id=acme run_id=team']);
  assert.ok(l.incidents.every((i) => i.turn === 3));
});

test('fact lifecycle: said, extracted, written, read, truncated, then recalled or lost', () => {
  const lost = factLifecycle(trace({ checks: [{ kind: 'expect', turn: 3, text: 'November 20', pass: false, source: null }] }), 'November 20');
  assert.deepEqual(lost.steps.map((s) => s.kind), ['said', 'extracted', 'written', 'read', 'truncated', 'lost']);
  assert.equal(lost.outcome, 'lost');
  assert.match(lost.steps.find((s) => s.kind === 'truncated').detail, /turn 1 fell off/);
  assert.equal(factLifecycle(trace(), 'something never said').outcome, 'never seen');
});

test('budget series and run summary', () => {
  const t = trace({ checks: [{ kind: 'expect', turn: 3, text: 'November 20', pass: true, source: 'memory' }, { kind: 'forbid', turn: 3, text: 'medical leave', pass: false, source: 'memory' }] });
  const b = budgetSeries(t);
  assert.deepEqual(b.map((x) => [x.turn, x.total, x.truncated]), [[1, 120, 0], [3, 30000, 5000]]);
  const s = runSummary(t);
  assert.equal(s.facts_introduced.value, 2);
  assert.equal(s.facts_stored.value, 2);
  assert.deepEqual([s.recalled_when_needed.value, s.recalled_when_needed.of], [1, 1]);
  assert.equal(s.forbidden_seen.value, 1);
  assert.deepEqual([s.peak_context.value, s.peak_context.turns[0]], [30000, 3]);
  assert.equal(s.leakage_events.value, 2);
});

test('diff: facts bucketed and one verdict per difference', () => {
  const a = trace({ checks: [{ kind: 'expect', turn: 3, text: 'November 20', pass: true, source: 'memory' }] });
  const b = trace({ checks: [{ kind: 'expect', turn: 3, text: 'November 20', pass: false, source: null }] });
  b.run = { ...b.run, id: 'r2', meta: { ...b.run.meta, llm_calls: 5 } };
  const d = diffRuns(a, b);
  assert.equal(d.facts.only_a.length, 1);
  assert.ok(d.verdicts.some((v) => v === 'B lost "November 20" at turn 3; A recalled it from memory.'));
  assert.ok(d.verdicts.some((v) => /A made 3 Claude call\(s\), B made 5/.test(v)));
  assert.ok(d.same_scenario);
});

test('contracts: YAML parsing and each assertion form', () => {
  const list = parseContracts(EXAMPLE_CONTRACTS);
  assert.equal(list.length, 6);
  assert.throws(() => parseContracts('contracts:\n  - name: x\n'), /no assert/);

  const t = trace({
    checks: [{ kind: 'expect', turn: 3, text: 'November 20', pass: true, source: 'memory' }],
    extra: [
      ev('spawn', 3, { child: 'r', prompt: 'go' }),
      ev('return', 3, { child: 'r', facts_learned: ['Postgres 16 is supported'] }, 3.5),
      ev('session', 3, { kind: 'new', scope: { user_id: 'acme' } }, 3.6),
      ev('turn', 4, { role: 'user', text: 'which postgres?', tokens: 4 }),
      ev('read', 4, { query: 'which postgres?', scope: { user_id: 'acme' }, hits: [{ id: 'm3', text: 'Postgres 16 is supported by the vendor.', score: 0.7 }], tokens: 9, context: ctx(200, 9) }),
      ev('write', 4, { op: 'add', memory_id: 'm4', text: 'x', scope: { user_id: 'acme' }, valid_at: 4, readable_from: 6 }),
    ],
  });
  const r = checkContracts(`contracts:
  - name: budget
    assert: context.total <= 25000 on every turn
  - name: group gate
    assert: MEMORY.md never read when session.kind == group
  - name: leaks
    assert: no leaks
  - name: handoff
    assert: every fact in child.facts_learned is recallable in next session
  - name: recall
    assert: "November 20" is recalled at turn 3
  - name: size
    assert: memories <= 5
  - name: lag
    assert: write_to_readable_turns <= 1 for 50% of writes
  - name: ground truth
    assert: checks pass
  - name: nonsense
    assert: the moon is cheese`, t);
  const by = Object.fromEntries(r.results.map((x) => [x.name, x]));
  assert.equal(by.budget.pass, false);
  assert.deepEqual(by.budget.turns, [3]);
  assert.equal(by['group gate'].pass, false);
  assert.equal(by.leaks.pass, false);
  assert.equal(by.handoff.pass, true);
  assert.equal(by.recall.pass, true);
  assert.equal(by.size.pass, true);
  assert.equal(by.lag.pass, true, '3 of 4 writes are readable at once');
  assert.equal(by['ground truth'].pass, true);
  assert.match(by.nonsense.detail, /Unknown assertion/);
  assert.equal(r.ok, false);
});
