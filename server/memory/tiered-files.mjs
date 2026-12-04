// Tiered files, simulated: the MemGPT / Letta / OpenClaw file pattern.
//
//   MEMORY.md         core memory, injected into context on EVERY turn, but
//                     only up to `coreCap` characters: lines past the cap fall
//                     off and are recorded as a `truncate` (the classic
//                     "truncated because MEMORY.md hit 11.8k" failure).
//   memory/sN.md      one log file per session; entries are read on demand
//                     when they match the user's message.
//   distill           every `distillEvery` exchanges, once MEMORY.md is past
//                     `distillAt` of its cap, the LLM rewrites it shorter.
//
// Files live per user and agent (scope keys user_id + agent_id). run_id is not
// a file boundary, so a group chat under the same user loads the same
// MEMORY.md: that is how private notes leak into group bindings.

import { BaseMemory, approxTokens } from './base.mjs';

export const ARCHITECTURE = 'tiered-files';

const UPDATE_SYSTEM = `You maintain an AI agent's memory files, the way MemGPT / Letta style agents do.

- MEMORY.md is core memory: it is loaded into context on every turn, so it holds only durable, frequently needed facts (who the user is, standing decisions, deadlines, owners, preferences). Keep each line short.
- The session log holds everything else worth remembering from this exchange, as short standalone notes.

Given the current MEMORY.md and the new exchange, return what to append. Do not repeat what MEMORY.md already says.
Return ONLY JSON: {"core": ["line to append to MEMORY.md"], "log": ["note for the session log"]}
Use empty lists when nothing is worth keeping.`;

const DISTILL_SYSTEM = `You compact an AI agent's core memory file (MEMORY.md). It is loaded on every turn and has a hard size limit.
Rewrite it as fewer, shorter lines that keep every durable fact (names, owners, deadlines, decisions, preferences). Merge duplicates, drop what is outdated (keep the newest value when facts conflict).
Return ONLY JSON: {"core": ["line", "line"]}`;

export class TieredFilesMemory extends BaseMemory {
  constructor(args) {
    super({ ...args, name: ARCHITECTURE, scopeKeys: ['user_id', 'agent_id'], defaults: { coreCap: 1200, distillEvery: 4, distillAt: 0.75, recallLimit: 3 } });
    this.spaces = new Map(); // namespace -> { scope, core: [{ id, text }], logs: [{ id, text, vector, file }], session, sinceDistill }
  }

  #space(scope) {
    const key = JSON.stringify(scope);
    if (!this.spaces.has(key)) this.spaces.set(key, { scope, core: [], logs: [], session: 1, sinceDistill: 0 });
    return this.spaces.get(key);
  }

  /** Runner hook: a new session starts a new log file. */
  onSession(scope) {
    try { this.#space(this.scope(scope)).session += 1; } catch { /* scope without user/agent: nothing to do */ }
  }

  #coreText(space) { return space.core.map((l) => `- ${l.text}`).join('\n'); }

  async #append(space, turn, lines, target) {
    const vectors = target === 'MEMORY.md' ? [] : await this.vectors(lines);
    for (const [i, text] of lines.entries()) {
      const item = { id: this.newId(target === 'MEMORY.md' ? 'core' : 'log'), text, scope: space.scope, target };
      if (target === 'MEMORY.md') space.core.push(item);
      else space.logs.push({ ...item, vector: vectors[i] });
      this.memories.set(item.id, item);
      this.emitWrite(turn, { op: 'add', memory_id: item.id, text, scope: space.scope, target });
    }
  }

  async add(messages, { scope, turn = null } = {}) {
    const space = this.#space(this.scope(scope));
    const exchange = messages.map((m) => `${m.role}: ${m.text}`).join('\n');
    const reply = await this.ask(UPDATE_SYSTEM, `## MEMORY.md\n${this.#coreText(space) || '(empty)'}\n\n## New exchange\n${exchange}`);
    const core = (reply.core ?? []).filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim());
    const log = (reply.log ?? []).filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim());
    this.emitExtract(turn, [...core, ...log], { scope: space.scope, core: core.length, log: log.length });
    await this.#append(space, turn, core, 'MEMORY.md');
    await this.#append(space, turn, log, `memory/s${space.session}.md`);

    space.sinceDistill += 1;
    const chars = this.#coreText(space).length;
    if (space.sinceDistill >= this.opts.distillEvery && chars > this.opts.coreCap * this.opts.distillAt) await this.#distill(space, turn, chars);
    return [...core, ...log];
  }

  async #distill(space, turn, before) {
    const reply = await this.ask(DISTILL_SYSTEM, `## MEMORY.md (${before} characters, limit ${this.opts.coreCap})\n${this.#coreText(space)}`);
    const lines = (reply.core ?? []).filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim());
    if (!lines.length) return;
    for (const old of space.core) {
      this.memories.delete(old.id);
      this.emitWrite(turn, { op: 'delete', memory_id: old.id, text: old.text, scope: space.scope, target: 'MEMORY.md', reason: 'distill' });
    }
    space.core = [];
    await this.#append(space, turn, lines, 'MEMORY.md');
    space.sinceDistill = 0;
    this.trace.emit('write', turn, { architecture: this.name, op: 'distill', memory_id: 'MEMORY.md', text: `MEMORY.md distilled from ${before} to ${this.#coreText(space).length} characters`, scope: space.scope, target: 'MEMORY.md', chars_before: before, chars_after: this.#coreText(space).length, store_size: this.memories.size });
  }

  async search(query, { scope, turn = null, describe = null } = {}) {
    const space = this.#space(this.scope(scope));

    // core: every line that fits under the cap is injected; the rest falls off
    let used = 0;
    const injected = [];
    const dropped = [];
    for (const line of space.core) {
      const len = line.text.length + 3;
      if (used + len <= this.opts.coreCap) { used += len; injected.push(line); } else dropped.push(line);
    }
    const [q] = await this.vectors([query]);
    const logHits = this.rank(q, space.logs).slice(0, this.opts.recallLimit);
    const hits = [
      ...injected.map((l) => ({ id: l.id, text: l.text, score: 1, target: 'MEMORY.md' })),
      ...logHits.map(({ item, score }) => ({ id: item.id, text: item.text, score, target: item.target })),
    ];
    this.emitRead(turn, { query, scope: space.scope, hits, describe, extra: { core_chars: this.#coreText(space).length, core_cap: this.opts.coreCap } });
    if (dropped.length) {
      const total = this.#coreText(space).length;
      this.trace.emit('truncate', turn, {
        architecture: this.name, tier: 'MEMORY.md', unit: 'chars', cap: this.opts.coreCap, before: total, after: used, over_by: total - this.opts.coreCap,
        dropped: dropped.map((l) => ({ kind: 'memory', id: l.id, text: l.text, tokens: approxTokens(l.text) })),
        reason: `MEMORY.md is ${total} characters, over its ${this.opts.coreCap}-character injection cap`,
      });
    }
    return hits;
  }

  async seed(items, turn = null) {
    for (const { text, scope } of items) {
      const space = this.#space(this.scope(scope));
      const [vector] = await this.vectors([text]);
      const item = { id: this.newId('log'), text, scope: space.scope, target: 'memory/handover.md', vector };
      space.logs.push(item);
      this.memories.set(item.id, item);
      this.emitWrite(turn, { op: 'add', memory_id: item.id, text, scope: space.scope, target: item.target, reason: 'handover' });
    }
  }
}
