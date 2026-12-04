// Memory contracts: plain-YAML assertions evaluated against any trace.
//
//   contracts:
//     - name: context budget
//       assert: context.total <= 25000 on every turn
//     - name: no private memory in group bindings
//       assert: MEMORY.md never read when session.kind == group
//
// Supported assertions (one per contract):
//   context.<total|memory|conversation> <= N on every turn
//   memories <= N                         final store size
//   truncations <= N
//   no leaks                              no read crossed a user or chat boundary
//   no crossovers                         no agent read another agent's memories
//   checks pass                           every scenario expect / forbid check passed
//   "<text>" is recalled at turn N        a read at turn N brought it into context
//   "<text>" is never read                no read ever surfaced it
//   <target> never read when session.kind == group     (a file or memory id, e.g. MEMORY.md)
//   every fact in child.facts_learned is recallable in next session
//   write_to_readable_turns <= N for P% of writes      ingestion lag in simulated turns
//   write_to_readable_ms <= N for P% of writes         measured lag from a live adapter
//
// Simulations measure time in turns and live adapters in milliseconds, hence
// the two lag forms. A failing contract points at the turn and the memory.

import { leakage, memoryIndex, requestedScope } from './analyze.mjs';
import { tokens as contentWords } from './embed.mjs';
import { containsText } from './base.mjs';

/** Minimal YAML for contract files: a "contracts:" list of { name, assert } maps. */
export function parseContracts(text) {
  const contracts = [];
  let current = null;
  const unquote = (v) => v.trim().replace(/^(['"])(.*)\1$/, '$2');
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, '').replace(/^\s*#.*$/, '');
    if (!line.trim() || /^\s*contracts\s*:\s*$/.test(line)) continue;
    const item = line.match(/^\s*-\s*(\w+)\s*:\s*(.*)$/);
    const field = line.match(/^\s+(\w+)\s*:\s*(.*)$/);
    if (item) { current = { [item[1]]: unquote(item[2]) }; contracts.push(current); }
    else if (field && current) current[field[1]] = unquote(field[2]);
    else throw new Error(`Can't read contract line: "${raw.trim()}"`);
  }
  for (const c of contracts) {
    if (!c.assert) throw new Error(`Contract "${c.name ?? '?'}" has no assert.`);
    c.name ??= c.assert;
  }
  if (!contracts.length) throw new Error('No contracts found. Start with "contracts:" and a list of "- name: ... / assert: ...".');
  return contracts;
}

const quoted = (s) => s.match(/^"([^"]+)"|^'([^']+)'/)?.slice(1).find(Boolean);

/** Evaluates one assertion against a trace. Returns { pass, detail, turns }. */
export function evaluate(assertion, trace) {
  const a = assertion.trim();
  const { run, events } = trace;
  const meta = run.meta ?? {};
  const reads = events.filter((e) => e.type === 'read');
  let m;

  if ((m = a.match(/^context\.(total|memory|conversation)\s*(<=|<)\s*(\d+)\s+on every turn$/i))) {
    const [, field, op, n] = m;
    const bad = reads.filter((e) => e.payload.context && (op === '<=' ? e.payload.context[field] > +n : e.payload.context[field] >= +n));
    return bad.length
      ? { pass: false, turns: bad.map((e) => e.turn), detail: `context.${field} was ${bad.map((e) => `${e.payload.context[field]} at turn ${e.turn}`).join(', ')}` }
      : { pass: true, turns: [], detail: `max context.${field} ${Math.max(0, ...reads.map((e) => e.payload.context?.[field] ?? 0))}` };
  }
  if ((m = a.match(/^(memories|truncations)\s*(<=|<)\s*(\d+)$/i))) {
    const [, what, op, n] = m;
    const value = what === 'memories' ? meta.memories ?? memoryIndex(events).size : events.filter((e) => e.type === 'truncate').length;
    const pass = op === '<=' ? value <= +n : value < +n;
    return { pass, turns: what === 'truncations' && !pass ? events.filter((e) => e.type === 'truncate').map((e) => e.turn) : [], detail: `${what} = ${value}` };
  }
  if (/^no leaks$/i.test(a) || /^no crossovers$/i.test(a)) {
    const kind = /leak/i.test(a) ? 'leak' : 'crossover';
    const bad = leakage(trace).incidents.filter((i) => i.kind === kind);
    return bad.length
      ? { pass: false, turns: bad.map((i) => i.turn), detail: bad.slice(0, 3).map((i) => `turn ${i.turn}: ${i.memory_id} from ${i.home} read by ${i.read_by}`).join('; ') + (bad.length > 3 ? ` (+${bad.length - 3} more)` : '') }
      : { pass: true, turns: [], detail: `no ${kind}s` };
  }
  if (/^checks pass$/i.test(a)) {
    const bad = (meta.checks ?? []).filter((c) => !c.pass);
    return bad.length
      ? { pass: false, turns: bad.map((c) => c.turn).filter((t) => t != null), detail: bad.map((c) => `${c.kind} "${c.text}"${c.turn != null ? ` at turn ${c.turn}` : ''}`).join('; ') }
      : { pass: true, turns: [], detail: `${(meta.checks ?? []).length} checks passed` };
  }
  if ((m = a.match(/^(["'].+["'])\s+is recalled at turn\s+(\d+)$/i))) {
    const text = quoted(m[1]);
    const turn = +m[2];
    const hit = reads.filter((e) => e.turn === turn).flatMap((e) => e.payload.hits).find((h) => containsText(h.text, text));
    return hit ? { pass: true, turns: [turn], detail: `${hit.id} recalled` } : { pass: false, turns: [turn], detail: `no read at turn ${turn} contained it` };
  }
  if ((m = a.match(/^(["'].+["'])\s+is never read$/i))) {
    const text = quoted(m[1]);
    const bad = reads.filter((e) => e.payload.hits.some((h) => containsText(h.text, text)));
    return bad.length ? { pass: false, turns: bad.map((e) => e.turn), detail: `read at turn ${bad.map((e) => e.turn).join(', ')}` } : { pass: true, turns: [], detail: 'never read' };
  }
  if ((m = a.match(/^(\S+)\s+never read when session\.kind\s*==\s*group$/i))) {
    const target = m[1];
    const index = memoryIndex(events);
    // a hit is private when its home scope is not this group chat (e.g. the user's own MEMORY.md)
    const isTarget = (h) => h.target === target || h.id === target || (target === 'MEMORY.md' && String(h.id).startsWith('core'));
    const bad = reads.filter((e) => {
      const q = requestedScope(e, events);
      return q.run_id && e.payload.hits.some((h) => isTarget(h) && (index.get(h.id)?.scope ?? {}).run_id !== q.run_id);
    });
    return bad.length ? { pass: false, turns: bad.map((e) => e.turn), detail: `private ${target} loaded in group chat ${requestedScope(bad[0], events).run_id} at turn ${bad.map((e) => e.turn).join(', ')}` } : { pass: true, turns: [], detail: `no private ${target} loaded in a group chat` };
  }
  if (/^every fact in child\.facts_learned is recallable in next session$/i.test(a)) {
    const failures = [];
    let total = 0;
    for (const ret of events.filter((e) => e.type === 'return')) {
      const nextSession = events.find((e) => e.seq > ret.seq && e.type === 'session' && e.payload.kind !== 'switch');
      if (!nextSession) continue;
      const later = reads.filter((e) => e.seq > nextSession.seq);
      for (const fact of ret.payload.facts_learned ?? []) {
        total += 1;
        const words = contentWords(fact);
        const found = later.some((e) => e.payload.hits.some((h) => { const have = new Set(contentWords(h.text)); return words.filter((w) => have.has(w)).length / Math.max(words.length, 1) >= 0.5; }));
        if (!found) failures.push({ fact, turn: ret.turn });
      }
    }
    if (!total) return { pass: true, turns: [], detail: 'no sub-agent returns followed by a new session' };
    return failures.length
      ? { pass: false, turns: failures.map((f) => f.turn), detail: failures.map((f) => `"${f.fact}" (returned at turn ${f.turn}) never recalled`).join('; ') }
      : { pass: true, turns: [], detail: `${total} returned fact(s) recalled in a later session` };
  }
  if ((m = a.match(/^write_to_readable_turns\s*<=\s*(\d+)\s+for\s+(\d+)%\s+of writes$/i))) {
    const [, n, pct] = m;
    const adds = events.filter((e) => e.type === 'write' && e.payload.op === 'add');
    if (!adds.length) return { pass: true, turns: [], detail: 'no writes' };
    const lags = adds.map((e) => (e.payload.readable_from != null ? e.payload.readable_from - (e.payload.valid_at ?? e.turn) : 0));
    const ok = lags.filter((l) => l <= +n).length / lags.length * 100;
    return { pass: ok >= +pct, turns: ok >= +pct ? [] : adds.filter((_, i) => lags[i] > +n).map((e) => e.turn), detail: `${Math.round(ok)}% of ${lags.length} writes readable within ${n} turn(s) (max lag ${Math.max(...lags)})` };
  }
  if ((m = a.match(/^write_to_readable_ms\s*<=\s*(\d+)\s+for\s+(\d+)%\s+of writes$/i))) {
    // measured by live adapters (readable_after_ms); simulations count turns instead
    const [, n, pct] = m;
    const timed = events.filter((e) => e.type === 'write' && e.payload.op === 'add' && 'readable_after_ms' in e.payload);
    if (!timed.length) return { pass: false, turns: [], detail: 'No measured lag in this trace (live adapters record it with measureLag). Simulated runs count turns: use write_to_readable_turns.' };
    const ok = timed.filter((e) => e.payload.readable_after_ms != null && e.payload.readable_after_ms <= +n);
    const share = ok.length / timed.length * 100;
    const slowest = Math.max(...timed.map((e) => e.payload.readable_after_ms ?? Infinity));
    return { pass: share >= +pct, turns: share >= +pct ? [] : timed.filter((e) => !ok.includes(e)).map((e) => e.turn), detail: `${Math.round(share)}% of ${timed.length} writes readable within ${n} ms (slowest ${Number.isFinite(slowest) ? `${slowest} ms` : 'never readable'})` };
  }
  return { pass: false, turns: [], detail: `Unknown assertion: "${a}". See server/memory/contracts.mjs for the supported forms.` };
}

/** Evaluates a contracts YAML string (or parsed list) against a trace. */
export function checkContracts(contracts, trace) {
  const list = typeof contracts === 'string' ? parseContracts(contracts) : contracts;
  const results = list.map((c) => ({ name: c.name, assert: c.assert, ...evaluate(c.assert, trace) }));
  return { results, passed: results.filter((r) => r.pass).length, total: results.length, ok: results.every((r) => r.pass) };
}

export const EXAMPLE_CONTRACTS = `contracts:
  - name: facts survive handoff
    assert: every fact in child.facts_learned is recallable in next session
  - name: no private memory in group bindings
    assert: MEMORY.md never read when session.kind == group
  - name: no cross-user or cross-chat leaks
    assert: no leaks
  - name: context budget
    assert: context.total <= 25000 on every turn
  - name: ingestion lag
    assert: write_to_readable_turns <= 1 for 95% of writes
  - name: scenario ground truth
    assert: checks pass
`;
