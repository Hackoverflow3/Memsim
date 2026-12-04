// Views computed from a trace ({ run, events }): the run summary, fact
// lifecycle, leakage map, budget over time and the diff of two runs. Pure
// functions, shared by the API, the contracts and the CLI, so every surface
// reports the same numbers.

import { tokens as contentWords } from './embed.mjs';
import { normalizeText } from './base.mjs';

const KEYS = ['user_id', 'agent_id', 'run_id'];
const scopeLabel = (s) => KEYS.filter((k) => s?.[k]).map((k) => `${k}=${s[k]}`).join(' ') || '(unscoped)';
const lc = (s) => String(s ?? '').toLowerCase();

/** Replays write events: every memory's home scope, current text, and history. */
export function memoryIndex(events) {
  const index = new Map(); // id -> { id, scope, text, alive, history: [{ turn, op, text }] }
  for (const e of events) {
    if (e.type !== 'write' || !e.payload.memory_id || e.payload.op === 'distill') continue;
    const p = e.payload;
    const m = index.get(p.memory_id) ?? { id: p.memory_id, scope: p.scope ?? {}, text: p.text, alive: true, target: p.target ?? null, history: [] };
    m.history.push({ turn: e.turn, t: e.t, op: p.op, text: p.text, old_text: p.old_text ?? null, reason: p.reason ?? null });
    if (p.op === 'add' || p.op === 'update') { m.text = p.text; m.alive = true; }
    if (p.op === 'delete' || p.op === 'expire') m.alive = false;
    index.set(p.memory_id, m);
  }
  return index;
}

/**
 * Leak rules, per read hit, comparing the memory's home scope with the scope of the query:
 *   leak        a different user's memory, or a private memory (no run_id) read inside a
 *               shared chat (the query names a run_id), or another chat's memory
 *   crossover   another agent's memory (a skill or sub-agent reading a sibling's notes)
 */
export function classifyRead(home = {}, query = {}) {
  if (home.user_id && query.user_id && home.user_id !== query.user_id) return 'leak';
  if (query.run_id && home.run_id !== query.run_id) return 'leak';
  if (home.agent_id && home.agent_id !== query.agent_id) return 'crossover';
  return null;
}

/** The scope the agent asked with at a read: recorded on the read, or the scope of that turn (older traces). */
export function requestedScope(read, events) {
  return read.payload.requested_scope ?? events.find((e) => e.type === 'turn' && e.turn === read.turn)?.payload.scope ?? read.payload.scope ?? {};
}

export function leakage({ events }) {
  const index = memoryIndex(events);
  const cells = new Map(); // `${scope}|${memoryId}` -> { scope, memory_id, reads, turns, kind }
  const incidents = [];
  for (const e of events.filter((x) => x.type === 'read')) {
    const q = requestedScope(e, events);
    for (const h of e.payload.hits) {
      const home = h.owner ?? index.get(h.id)?.scope ?? {};
      const kind = classifyRead(home, q);
      const key = `${scopeLabel(q)}|${h.id}`;
      const cell = cells.get(key) ?? { scope: scopeLabel(q), memory_id: h.id, text: h.text, home: scopeLabel(home), reads: 0, turns: [], kind: null };
      cell.reads += 1;
      cell.turns.push(e.turn);
      if (kind && (cell.kind !== 'leak')) cell.kind = kind;
      cells.set(key, cell);
      if (kind) incidents.push({ turn: e.turn, t: e.t, kind, memory_id: h.id, text: h.text, home: scopeLabel(home), read_by: scopeLabel(q), query: e.payload.query });
    }
  }
  const scopes = [...new Set([...cells.values()].map((c) => c.scope))];
  const memories = [...new Set([...cells.values()].map((c) => c.memory_id))].map((id) => {
    const c = [...cells.values()].find((x) => x.memory_id === id);
    return { id, text: c.text, home: c.home };
  });
  return { scopes, memories, cells: [...cells.values()], incidents, leaks: incidents.filter((i) => i.kind === 'leak').length, crossovers: incidents.filter((i) => i.kind === 'crossover').length };
}

export function budgetSeries({ events }) {
  return events.filter((e) => e.type === 'read' && e.payload.context).map((e) => {
    const cut = events.find((x) => x.type === 'truncate' && x.turn === e.turn && x.payload.unit !== 'chars');
    const tierCut = events.find((x) => x.type === 'truncate' && x.turn === e.turn && x.payload.unit === 'chars');
    return { turn: e.turn, ...e.payload.context, truncated: cut?.payload.over_by ?? 0, dropped: cut?.payload.dropped ?? [], core_truncated: tierCut ? tierCut.payload.over_by : 0 };
  });
}

/** Every event that touched a fact (matched by a phrase), in order, ending in how it ended. */
export function factLifecycle({ run, events }, phrase) {
  const p = normalizeText(phrase);
  if (!p) return { phrase, steps: [], outcome: null };
  const words = contentWords(p);
  const matches = (text) => {
    const t = normalizeText(text);
    if (t.includes(p)) return true;
    if (words.length < 2) return false;
    const have = new Set(contentWords(t));
    return words.filter((w) => have.has(w)).length / words.length >= 0.75;
  };
  const ids = new Set();
  const steps = [];
  for (const e of events) {
    const x = e.payload;
    if (e.type === 'turn' && matches(x.text)) steps.push({ turn: e.turn, t: e.t, kind: 'said', detail: `${x.role}: ${x.text}` });
    if (e.type === 'return' && x.facts_learned?.some(matches)) steps.push({ turn: e.turn, t: e.t, kind: 'returned', detail: `${x.child} reported: ${x.facts_learned.filter(matches).join('; ')}` });
    if (e.type === 'extract' && x.facts?.some(matches)) steps.push({ turn: e.turn, t: e.t, kind: 'extracted', detail: x.facts.filter(matches).join(' | ') });
    if (e.type === 'write' && x.memory_id && (matches(x.text) || matches(x.old_text) || ids.has(x.memory_id))) {
      if (matches(x.text) || matches(x.old_text)) ids.add(x.memory_id);
      const where = x.target ? ` to ${x.target}` : '';
      const verb = { add: `written${where}`, update: 'updated', delete: 'deleted', expire: 'expired (kept as history)' }[x.op] ?? x.op;
      steps.push({ turn: e.turn, t: e.t, kind: x.op === 'add' ? 'written' : x.op, memory_id: x.memory_id, detail: `${x.memory_id} ${verb}${x.reason ? ` (${x.reason})` : ''}: ${x.text}${x.old_text ? `  (was: ${x.old_text})` : ''}` });
    }
    if (e.type === 'read') {
      const hit = x.hits.find((h) => ids.has(h.id) || matches(h.text));
      if (hit) steps.push({ turn: e.turn, t: e.t, kind: 'read', memory_id: hit.id, detail: `recalled ${hit.id}${hit.score != null ? ` (score ${hit.score})` : ''} for "${x.query}"` });
    }
    if (e.type === 'truncate') {
      const gone = x.dropped.filter((d) => (d.kind === 'memory' && (ids.has(d.id) || matches(d.text))) || (d.kind === 'turn' && steps.some((s) => s.kind === 'said' && s.turn === d.turn)));
      if (gone.length) steps.push({ turn: e.turn, t: e.t, kind: 'truncated', detail: `${x.reason}: ${gone.map((d) => (d.kind === 'turn' ? `turn ${d.turn}` : d.id)).join(', ')} fell off (${x.over_by} ${x.unit ?? 'tokens'} over the ${x.cap} cap)` });
    }
  }
  const checks = (run?.meta?.checks ?? []).filter((c) => c.kind === 'expect' && (matches(c.text) || normalizeText(c.text).includes(p) || p.includes(normalizeText(c.text))));
  for (const c of checks) steps.push({ turn: c.turn, t: c.turn + 0.95, kind: c.pass ? 'recalled' : 'lost', detail: c.pass ? `needed at turn ${c.turn} and found in ${c.source}` : `needed at turn ${c.turn} but not in context` });
  steps.sort((a, b) => (a.t ?? a.turn) - (b.t ?? b.turn));
  const last = [...steps].reverse().find((s) => ['lost', 'recalled', 'deleted', 'expire', 'truncated'].includes(s.kind));
  return { phrase, steps, outcome: last ? last.kind : steps.length ? 'stored' : 'never seen' };
}

/** One screen per run, every number pointing at the turns where it happened. */
export function runSummary(trace) {
  const { run, events } = trace;
  const meta = run.meta ?? {};
  const writes = events.filter((e) => e.type === 'write' && e.payload.memory_id && e.payload.op !== 'distill');
  const extracts = events.filter((e) => e.type === 'extract');
  const reads = events.filter((e) => e.type === 'read');
  const budget = budgetSeries(trace);
  const leaks = leakage(trace);
  const checks = meta.checks ?? [];
  const peak = budget.reduce((best, b) => (b.total > (best?.total ?? -1) ? b : best), null);
  return {
    facts_introduced: { value: extracts.reduce((n, e) => n + (e.payload.facts?.length ?? 0), 0), turns: extracts.filter((e) => e.payload.facts?.length).map((e) => e.turn) },
    facts_stored: { value: writes.filter((e) => e.payload.op === 'add').length, turns: [...new Set(writes.filter((e) => e.payload.op === 'add').map((e) => e.turn))] },
    facts_changed: { value: writes.filter((e) => ['update', 'delete', 'expire'].includes(e.payload.op)).length, turns: [...new Set(writes.filter((e) => ['update', 'delete', 'expire'].includes(e.payload.op)).map((e) => e.turn))] },
    recalled_when_needed: { value: checks.filter((c) => c.kind === 'expect' && c.pass).length, of: checks.filter((c) => c.kind === 'expect').length, turns: checks.filter((c) => c.kind === 'expect' && c.pass).map((c) => c.turn) },
    dropped: { value: checks.filter((c) => c.kind === 'expect' && !c.pass).length, turns: checks.filter((c) => c.kind === 'expect' && !c.pass).map((c) => c.turn) },
    leakage_events: { value: leaks.leaks, crossovers: leaks.crossovers, turns: [...new Set(leaks.incidents.map((i) => i.turn))] },
    forbidden_seen: { value: checks.filter((c) => c.kind === 'forbid' && !c.pass).length, turns: checks.filter((c) => c.kind === 'forbid' && !c.pass).map((c) => c.turn) },
    peak_context: { value: peak?.total ?? 0, cap: peak?.cap ?? null, turns: peak ? [peak.turn] : [] },
    memory_tokens_per_turn: budget.map((b) => ({ turn: b.turn, tokens: b.memory })),
    avg_memory_tokens: budget.length ? Math.round(budget.reduce((n, b) => n + b.memory, 0) / budget.length) : 0,
    truncations: { value: events.filter((e) => e.type === 'truncate').length, turns: events.filter((e) => e.type === 'truncate').map((e) => e.turn) },
    reads: reads.length,
    llm_calls: meta.llm_calls ?? null,
    store_size: meta.memories ?? null,
    // the subscription has no per-call price; tokens show memory's share of context instead
    memory_share: budget.length ? Math.round((budget.reduce((n, b) => n + b.memory, 0) / Math.max(budget.reduce((n, b) => n + b.total, 0), 1)) * 100) : 0,
  };
}

/** Two traces side by side: facts, per-turn overlay, events, and one verdict per difference. */
export function diffRuns(a, b) {
  const label = (t, fallback) => t.run.name + (t.run.architecture ? ` · ${t.run.architecture}` : '') || fallback;
  const ca = new Map((a.run.meta?.checks ?? []).map((c) => [`${c.kind}|${c.turn}|${c.text}`, c]));
  const cb = new Map((b.run.meta?.checks ?? []).map((c) => [`${c.kind}|${c.turn}|${c.text}`, c]));
  const facts = { both: [], only_a: [], only_b: [], neither: [] };
  const verdicts = [];
  for (const [key, x] of ca) {
    const y = cb.get(key);
    if (!y) continue;
    const bucket = x.pass && y.pass ? 'both' : x.pass ? 'only_a' : y.pass ? 'only_b' : 'neither';
    facts[bucket].push({ kind: x.kind, turn: x.turn, text: x.text, a: x.source, b: y.source });
    if (x.pass !== y.pass) {
      const [winner, loser, w] = x.pass ? ['A', 'B', x] : ['B', 'A', y];
      verdicts.push(x.kind === 'forbid'
        ? `${loser} exposed "${x.text}" at turn ${x.turn}; ${winner} kept it out.`
        : `${loser} lost "${x.text}" at turn ${x.turn}; ${winner} recalled it from ${w.source}.`);
    }
  }
  const sa = budgetSeries(a), sb = budgetSeries(b);
  const turns = [...new Set([...sa, ...sb].map((x) => x.turn))].sort((p, q) => p - q);
  const overlay = turns.map((t) => {
    const x = sa.find((s) => s.turn === t), y = sb.find((s) => s.turn === t);
    return { turn: t, a: x ? { total: x.total, memory: x.memory, truncated: x.truncated } : null, b: y ? { total: y.total, memory: y.memory, truncated: y.truncated } : null };
  });
  const la = leakage(a), lb = leakage(b);
  const ev = (t, l) => [
    ...t.events.filter((e) => e.type === 'truncate').map((e) => ({ turn: e.turn, kind: 'truncate', detail: e.payload.reason })),
    ...l.incidents.map((i) => ({ turn: i.turn, kind: i.kind, detail: `${i.memory_id} (${i.home}) read by ${i.read_by}` })),
  ].sort((p, q) => p.turn - q.turn);
  const ma = a.run.meta ?? {}, mb = b.run.meta ?? {};
  if (la.leaks !== lb.leaks) verdicts.push(`${la.leaks > lb.leaks ? 'A' : 'B'} leaked across scopes ${Math.max(la.leaks, lb.leaks)} time(s); ${la.leaks > lb.leaks ? 'B' : 'A'} ${Math.min(la.leaks, lb.leaks) ? `only ${Math.min(la.leaks, lb.leaks)}` : 'never'}.`);
  const pa = Math.max(0, ...sa.map((s) => s.total)), pb = Math.max(0, ...sb.map((s) => s.total));
  if (pa && pb && Math.abs(pa - pb) / Math.max(pa, pb) > 0.15) verdicts.push(`${pa > pb ? 'A' : 'B'} peaked at ${Math.max(pa, pb)} context tokens, ${Math.round((Math.abs(pa - pb) / Math.min(pa, pb)) * 100)}% more than ${pa > pb ? 'B' : 'A'} (${Math.min(pa, pb)}).`);
  if (ma.llm_calls != null && mb.llm_calls != null && ma.llm_calls !== mb.llm_calls) verdicts.push(`A made ${ma.llm_calls} Claude call(s), B made ${mb.llm_calls}.`);
  if (!verdicts.length) verdicts.push('No differences in recall, leakage or context size.');
  return {
    a: { id: a.run.id, label: label(a, 'A'), score: ma.score ?? null, memories: ma.memories ?? null, llm_calls: ma.llm_calls ?? null, peak: pa, leaks: la.leaks },
    b: { id: b.run.id, label: label(b, 'B'), score: mb.score ?? null, memories: mb.memories ?? null, llm_calls: mb.llm_calls ?? null, peak: pb, leaks: lb.leaks },
    same_scenario: a.run.scenario != null && a.run.scenario === b.run.scenario,
    facts, overlay, events: { a: ev(a, la), b: ev(b, lb) }, verdicts,
  };
}
