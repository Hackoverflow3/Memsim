// Shared plumbing for the simulated memory architectures.
//
// Every architecture is a class with the same surface, so the scenario runner,
// the views and the contracts treat them alike:
//   await search(query, { scope, turn, describe })  -> hits [{ id, text, score }]
//        records a `read`: what is loaded into the agent's context this turn
//   await add(messages, { scope, turn })            -> applied writes
//        records `extract` and `write` events
//   memories                                        Map id -> { id, text, scope } of what is stored now
//   llmCalls                                        Claude calls made so far
//   export()                                        [{ text, scope }]  every stored item, for hand-over
//   await seed(items)                               load exported items without LLM calls (switch mid-run)
//
// Scopes are { user_id, agent_id, run_id }. Each architecture decides which
// keys it honours (`scopeKeys`); ignoring a key is how cross-scope leaks show up.

import { createHash } from 'node:crypto';
import { getEmbedder, cosine } from './embed.mjs';
import { parseJsonReply } from '../llm.mjs';

export const SCOPE_KEYS = ['user_id', 'agent_id', 'run_id'];

const MONTHS = { jan: 'january', feb: 'february', mar: 'march', apr: 'april', jun: 'june', jul: 'july', aug: 'august', sep: 'september', sept: 'september', oct: 'october', nov: 'november', dec: 'december' };

/** Text for ground-truth matching: case, punctuation, spacing and month abbreviations don't matter
 *  ("Nov. 20" matches "November 20"). */
export function normalizeText(s) {
  return String(s ?? '').toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]+/gu, ' ')
    .replace(/\b(jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)\b/g, (m) => MONTHS[m])
    .replace(/\s+/g, ' ')
    .trim();
}

/** True when `needle` appears in `haystack` after normalizing both. */
export const containsText = (haystack, needle) => normalizeText(haystack).includes(normalizeText(needle));
export const approxTokens = (text) => Math.ceil(String(text).length / 4);
export const md5 = (s) => createHash('md5').update(s).digest('hex');
export const round3 = (x) => Math.round(x * 1000) / 1000;

/** Keeps the scope keys an architecture honours. Throws if none is left. */
export function pickScope(scope = {}, keys = SCOPE_KEYS, name = 'This architecture') {
  const out = {};
  for (const k of keys) if (scope?.[k] != null && scope[k] !== '') out[k] = String(scope[k]);
  if (!Object.keys(out).length) throw new Error(`${name} needs a scope with one of: ${keys.join(', ')}`);
  return out;
}

/** A record is visible to a query scope when it matches every key the query names. */
export const inScope = (record, scope) => Object.entries(scope).every(([k, v]) => record.scope?.[k] === v);

export class BaseMemory {
  /** name: architecture id used in trace payloads; defaults: option defaults */
  constructor({ llm, trace, options = {}, name, defaults = {}, scopeKeys = SCOPE_KEYS }) {
    this.name = name;
    this.llm = llm;
    this.trace = trace;
    this.opts = { embedder: 'semantic', recallLimit: 5, threshold: 0.2, ...defaults, ...options };
    this.embedder = getEmbedder(this.opts.embedder);
    this.scopeKeys = scopeKeys;
    this.memories = new Map();
    this.llmCalls = 0;
    this.nextId = 1;
  }

  scope(scope) { return this.scopeKeys.length ? pickScope(scope, this.scopeKeys, this.name) : {}; }

  newId(prefix = 'm') { return `${prefix}${this.nextId++}`; }

  async ask(system, prompt) {
    this.llmCalls += 1;
    return parseJsonReply(await this.llm({ system, prompt }));
  }

  async vectors(texts) { return texts.length ? this.embedder.embed(texts) : []; }

  /** Items ranked by semantic similarity to a query vector (highest first, above threshold). */
  rank(queryVector, items, threshold = this.opts.threshold) {
    return items
      .map((item) => ({ item, score: round3(cosine(queryVector, item.vector)) }))
      .filter((r) => r.score >= threshold)
      .sort((a, b) => b.score - a.score);
  }

  emitExtract(turn, facts, extra = {}) {
    this.trace.emit('extract', turn, { architecture: this.name, facts, ...extra });
  }

  /** op: add | update | delete | expire | distill. Records one store change. */
  emitWrite(turn, entry) {
    const payload = { architecture: this.name, ...entry, chars: String(entry.text ?? '').length, store_size: this.memories.size };
    this.trace.emit('write', turn, payload);
    return entry;
  }

  emitRead(turn, { query, scope, hits, describe = null, extra = {} }) {
    this.trace.emit('read', turn, {
      architecture: this.name, query, scope, hits,
      tokens: hits.reduce((n, h) => n + approxTokens(h.text), 0),
      ...extra,
      ...(describe ? describe(hits) : {}),
    });
  }

  export() {
    return [...this.memories.values()].map((m) => ({ text: m.text, scope: m.scope }));
  }

  getAll(scope) {
    const s = this.scope(scope);
    return [...this.memories.values()].filter((m) => inScope(m, s)).map(({ vector, ...m }) => m);
  }
}
