// Hybrid, simulated: tiered files in front for control, a fact index behind
// them for scale (the idea doc's suggested default).
//
//   MEMORY.md    a small core file, injected every turn up to `coreCap`
//                characters (over the cap is truncated, as in tiered files),
//                distilled when it fills up.
//   fact index   everything else, as standalone facts in a vector index,
//                exact duplicates dropped, recalled top-k by similarity.
//   add          ONE LLM call files each new fact into the core or the index.
//
// Scoping is strict everywhere: user_id, agent_id and run_id all partition
// both tiers (a group chat gets its own core file), so private facts stay out
// of group bindings and one skill's settings stay out of another's.

import { BaseMemory, approxTokens, inScope, md5 } from './base.mjs';

export const ARCHITECTURE = 'hybrid';

const FILE_SYSTEM = `You maintain an AI agent's memory in two tiers.
- "core": a few short lines for MEMORY.md, which is loaded on every turn. Only durable facts needed all the time: who the user is, standing decisions, deadlines, owners, hard constraints. Usually zero or one line per exchange.
- "facts": every other memorable detail from the exchange, each one standalone sentence (name people and organisations; no pronouns). These go to a searchable index.
Do not repeat anything already in MEMORY.md or the related facts shown.
Return ONLY JSON: {"core": ["..."], "facts": ["..."]}`;

const DISTILL_SYSTEM = `You compact an AI agent's core memory file (MEMORY.md), which is loaded on every turn and has a hard size limit.
Rewrite it as fewer, shorter lines that keep every durable fact; merge duplicates and keep the newest value when facts conflict. Anything you leave out is moved to the searchable fact index, so be brief.
Return ONLY JSON: {"core": ["line"], "moved_to_index": ["fact no longer kept in core"]}`;

export class HybridMemory extends BaseMemory {
  constructor(args) {
    super({ ...args, name: ARCHITECTURE, defaults: { coreCap: 600, distillAt: 0.8, recallLimit: 4, existingLimit: 6 } });
    this.cores = new Map(); // scopeKey -> { scope, lines: [{ id, text }] }
    this.facts = [];        // { id, text, scope, vector, hash }
  }

  #core(scope) {
    const key = JSON.stringify(scope);
    if (!this.cores.has(key)) this.cores.set(key, { scope, lines: [] });
    return this.cores.get(key);
  }

  #coreText(core) { return core.lines.map((l) => `- ${l.text}`).join('\n'); }

  async #index(texts, scope, turn, reason) {
    const known = new Set(this.facts.filter((f) => JSON.stringify(f.scope) === JSON.stringify(scope)).map((f) => f.hash));
    const fresh = texts.filter((t) => !known.has(md5(t)));
    const vectors = await this.vectors(fresh);
    return fresh.map((text, i) => {
      const fact = { id: this.newId('f'), text, scope, vector: vectors[i], hash: md5(text), target: 'index' };
      this.facts.push(fact);
      this.memories.set(fact.id, fact);
      return this.emitWrite(turn, { op: 'add', memory_id: fact.id, text, scope, target: 'index', ...(reason ? { reason } : {}) });
    });
  }

  #coreAdd(core, text, turn, reason) {
    const line = { id: this.newId('core'), text, scope: core.scope, target: 'MEMORY.md' };
    core.lines.push(line);
    this.memories.set(line.id, line);
    return this.emitWrite(turn, { op: 'add', memory_id: line.id, text, scope: core.scope, target: 'MEMORY.md', ...(reason ? { reason } : {}) });
  }

  async add(messages, { scope, turn = null } = {}) {
    const s = this.scope(scope);
    const core = this.#core(s);
    const exchange = messages.map((m) => `${m.role}: ${m.text}`).join('\n');
    const [q] = await this.vectors([exchange]);
    const related = this.rank(q, this.facts.filter((f) => inScope(f, s)), -1).slice(0, this.opts.existingLimit).map((r) => r.item.text);

    const reply = await this.ask(FILE_SYSTEM, `## MEMORY.md\n${this.#coreText(core) || '(empty)'}\n\n## Related facts already indexed\n${JSON.stringify(related)}\n\n## New exchange\n${exchange}`);
    const coreLines = (reply.core ?? []).filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim());
    const facts = (reply.facts ?? []).filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim());
    this.emitExtract(turn, [...coreLines, ...facts], { scope: s, core: coreLines.length, facts: facts.length });

    const applied = coreLines.map((t) => this.#coreAdd(core, t, turn));
    applied.push(...await this.#index(facts, s, turn));
    const chars = this.#coreText(core).length;
    if (chars > this.opts.coreCap * this.opts.distillAt) await this.#distill(core, turn, chars);
    return applied;
  }

  async #distill(core, turn, before) {
    const reply = await this.ask(DISTILL_SYSTEM, `## MEMORY.md (${before} characters, limit ${this.opts.coreCap})\n${this.#coreText(core)}`);
    const lines = (reply.core ?? []).filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim());
    if (!lines.length) return;
    const moved = (reply.moved_to_index ?? []).filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim());
    for (const old of core.lines) {
      this.memories.delete(old.id);
      this.emitWrite(turn, { op: 'delete', memory_id: old.id, text: old.text, scope: core.scope, target: 'MEMORY.md', reason: 'distill' });
    }
    core.lines = [];
    for (const t of lines) this.#coreAdd(core, t, turn, 'distill');
    await this.#index(moved, core.scope, turn, 'moved out of MEMORY.md by distill');
    this.trace.emit('write', turn, { architecture: this.name, op: 'distill', memory_id: 'MEMORY.md', text: `MEMORY.md distilled from ${before} to ${this.#coreText(core).length} characters; ${moved.length} fact(s) moved to the index`, scope: core.scope, target: 'MEMORY.md', chars_before: before, chars_after: this.#coreText(core).length, store_size: this.memories.size });
  }

  async search(query, { scope, turn = null, describe = null } = {}) {
    const s = this.scope(scope);
    const core = this.#core(s);
    let used = 0;
    const injected = [];
    const dropped = [];
    for (const line of core.lines) {
      const len = line.text.length + 3;
      if (used + len <= this.opts.coreCap) { used += len; injected.push(line); } else dropped.push(line);
    }
    const [q] = await this.vectors([query]);
    const facts = this.rank(q, this.facts.filter((f) => inScope(f, s))).slice(0, this.opts.recallLimit);
    const hits = [
      ...injected.map((l) => ({ id: l.id, text: l.text, score: 1, target: 'MEMORY.md' })),
      ...facts.map(({ item, score }) => ({ id: item.id, text: item.text, score, target: 'index' })),
    ];
    this.emitRead(turn, { query, scope: s, hits, describe, extra: { core_chars: this.#coreText(core).length, core_cap: this.opts.coreCap } });
    if (dropped.length) {
      const total = this.#coreText(core).length;
      this.trace.emit('truncate', turn, {
        architecture: this.name, tier: 'MEMORY.md', unit: 'chars', cap: this.opts.coreCap, before: total, after: used, over_by: total - this.opts.coreCap,
        dropped: dropped.map((l) => ({ kind: 'memory', id: l.id, text: l.text, tokens: approxTokens(l.text) })),
        reason: `MEMORY.md is ${total} characters, over its ${this.opts.coreCap}-character injection cap`,
      });
    }
    return hits;
  }

  async seed(items, turn = null) {
    for (const { text, scope } of items) await this.#index([text], this.scope(scope), turn, 'handover');
  }
}
