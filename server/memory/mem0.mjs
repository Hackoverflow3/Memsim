// Mem0, simulated: Mem0's memory pipeline reimplemented so every step lands
// in a memsim trace. Two algorithms, both real Mem0 behaviour:
//
//   v3 (default, current mem0ai 3.x)  additive memory
//     add:    embed the exchange, pull the 10 closest existing memories, and ask
//             the LLM for NEW memories only (it may link them to existing ones).
//             Exact duplicates are dropped by hash. Nothing is ever updated or
//             deleted. Each memory's entities (names, ids, quoted terms) are
//             linked in an entity store; this replaced the old graph memory.
//     search: hybrid score = (semantic + BM25 + entity boost) / max possible,
//             semantic below `threshold` dropped, top-k returned.
//   v2 (classic Mem0)  extract, then reconcile
//     add:    the LLM extracts facts; each fact is compared with the closest
//             existing memories; the LLM picks ADD, UPDATE, DELETE or NONE.
//     search: semantic similarity only.
//
// In both, existing memories are shown to the LLM under small temporary ids
// ("0", "1", ...) as Mem0 does, so a made-up id can't touch an unrelated
// memory, and scopes (user_id / agent_id / run_id) filter every lookup the way
// Mem0's filters do: a query sees only memories matching every key it names.
//
// Kept simpler than the library: BM25 uses light stemming instead of Porter,
// entities come from regex rules instead of an NLP model, there is no reranker
// and no expiry. The scoring formula and thresholds follow mem0ai 3.3.

import { createHash } from 'node:crypto';
import { getEmbedder, cosine, tokens } from './embed.mjs';
import { parseJsonReply } from '../llm.mjs';

export const ARCHITECTURE = 'mem0';

export const DEFAULTS = {
  algorithm: 'v3',        // 'v3' (additive, current) | 'v2' (add / update / delete)
  embedder: 'semantic',   // 'semantic' | 'lexical'
  recallLimit: 5,         // memories returned by search / injected into context
  threshold: 0.1,         // minimum semantic similarity for a search hit (mem0 default)
  existingLimit: 10,      // v3: existing memories shown to the extractor (mem0 uses 10)
  candidateLimit: 5,      // v2: existing memories compared with each new fact
  entities: true,         // v3: entity linking + entity boost in search
};

const ENTITY_BOOST_WEIGHT = 0.5;  // mem0ai ENTITY_BOOST_WEIGHT
const ENTITY_MATCH_MIN = 0.5;     // entity similarity below this gives no boost

/* ------------------------------------------------------------------ prompts */

const ADDITIVE_SYSTEM = `You are a Memory Extractor for an AI agent's long-term memory. Your only operation is ADD: find every piece of memorable information in the new messages and write it as self-contained factual statements.

Extract from both roles. User messages reveal facts, preferences, plans, decisions, ownership, dates and constraints. Assistant messages contain recommendations, plans and agreements the user may refer back to; frame those in the user's context ("User was told ...").
- Each memory is one contextually rich, standalone statement of 15 to 80 words that makes sense without the conversation (name people and organisations instead of using pronouns).
- Do not repeat information already captured in the Existing Memories. If a new memory relates to existing ones (for example it changes or adds to them), still write it as a new memory and list the related existing ids in "linked_memory_ids".
- Skip greetings, generic acknowledgements and the assistant's comments about itself.
- If several topics come up, extract each one.

Return ONLY JSON, no other text:
{"memory": [{"id": "0", "text": "...", "attributed_to": "user", "linked_memory_ids": ["2"]}]}
"id" counts up from "0". "attributed_to" is "user" or "assistant". Return {"memory": []} if nothing is worth remembering.`;

const EXTRACT_SYSTEM = `You extract durable facts for an AI agent's long-term memory store.

From the conversation, pull out details worth remembering in a later session: preferences, plans, decisions, ownership, names, dates, deadlines, constraints, account and plan details, and changes to any of these.
- Write each fact as one short standalone sentence that makes sense without the conversation (name the subject instead of using "he" or "it").
- Take facts from what the user states or confirms. Ignore greetings, small talk, questions, and things the assistant only suggested.
- Keep facts in the language the user writes in.

Return JSON only, no other text: {"facts": ["...", "..."]}
Return {"facts": []} if nothing is worth remembering.`;

const DECIDE_SYSTEM = `You maintain an AI agent's long-term memory store. Compare newly extracted facts with the existing memories they were matched against, and decide one operation per memory.

- ADD: a new fact that no existing memory covers. Use id "new".
- UPDATE: an existing memory is about the same thing and the new fact changes it or adds detail. Keep its id, write the updated text, and copy the previous text into "old_memory". If both say the same thing, choose NONE instead.
- DELETE: a new fact makes an existing memory false and nothing replaces it. Keep its id.
- NONE: the existing memory stays as it is.

List every existing memory exactly once (with UPDATE, DELETE or NONE), followed by one ADD entry per genuinely new fact. Use only the ids you were given.

Return JSON only, no other text:
{"memory": [{"id": "0", "text": "...", "event": "UPDATE", "old_memory": "..."}, {"id": "new", "text": "...", "event": "ADD"}]}`;

/* ------------------------------------------------------------------ helpers */

const SCOPE_KEYS = ['user_id', 'agent_id', 'run_id'];
export const approxTokens = (text) => Math.ceil(text.length / 4);
const md5 = (s) => createHash('md5').update(s).digest('hex');
const round = (x) => Math.round(x * 1000) / 1000;

export function cleanScope(scope = {}) {
  const out = {};
  for (const k of SCOPE_KEYS) if (scope[k] != null && scope[k] !== '') out[k] = String(scope[k]);
  if (!Object.keys(out).length) throw new Error(`Mem0 needs a scope: one of ${SCOPE_KEYS.join(', ')}`);
  return out;
}

/** A record is visible to a query scope when it matches every key the query names. */
const inScope = (record, scope) => Object.entries(scope).every(([k, v]) => record.scope[k] === v);

const GENERIC_CAPS = new Set(('the a an i we you he she they it this that these those user users assistant agent ' +
  'hi hello thanks please yes no ok okay also quick update remind what when where who why how our your my ' +
  'monday tuesday wednesday thursday friday saturday sunday').split(' '));

/** Entities in a memory: quoted terms, capitalised names, identifiers with digits. Regex stand-in for mem0's NLP. */
export function extractEntities(text) {
  const found = new Map();
  const keep = (t) => {
    const clean = t.trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
    if (clean.length > 2 && !GENERIC_CAPS.has(clean.toLowerCase())) found.set(clean.toLowerCase(), clean);
  };
  for (const m of text.matchAll(/"([^"]{3,60})"/g)) keep(m[1]);
  // capitalised runs, continuing through numbers: "Acme Corp", "PROJ-12", "November 20"
  for (const m of text.matchAll(/\b[A-Z][\p{L}\p{N}]*(?:[ '-](?:[A-Z][\p{L}\p{N}]*|\d+\b))*/gu)) keep(m[0].replace(/'s$/, ''));
  for (const m of text.matchAll(/\b[\p{L}]*\d[\p{L}\p{N}._/-]*\b/gu)) if (/\p{L}/u.test(m[0]) || m[0].length > 3) keep(m[0]);
  return [...found.values()];
}

/** BM25 over the given records, squashed to 0..1 with mem0's sigmoid parameters. */
function bm25Scores(query, records) {
  const q = [...new Set(tokens(query))];
  if (!q.length || !records.length) return new Map();
  const docs = records.map((r) => tokens(r.text));
  const avg = docs.reduce((n, d) => n + d.length, 0) / docs.length || 1;
  const df = new Map(q.map((t) => [t, docs.filter((d) => d.includes(t)).length]));
  const [midpoint, steepness] = q.length <= 3 ? [5, 0.7] : q.length <= 6 ? [7, 0.6] : q.length <= 9 ? [9, 0.5] : [10, 0.5];
  const out = new Map();
  records.forEach((r, i) => {
    let raw = 0;
    for (const t of q) {
      const tf = docs[i].filter((w) => w === t).length;
      if (!tf) continue;
      const n = df.get(t);
      const idf = Math.log((docs.length - n + 0.5) / (n + 0.5) + 1);
      raw += idf * (tf * 2.5) / (tf + 1.5 * (0.25 + 0.75 * docs[i].length / avg));
    }
    if (raw > 0) out.set(r.id, 1 / (1 + Math.exp(-steepness * (raw - midpoint))));
  });
  return out;
}

/* ------------------------------------------------------------------- memory */

export class Mem0Memory {
  /**
   * llm:   async ({ system, prompt }) => string   (e.g. askClaude, or a stub in tests)
   * trace: a TraceRecorder
   */
  constructor({ llm, trace, options = {} }) {
    this.llm = llm;
    this.trace = trace;
    this.opts = { ...DEFAULTS, ...options };
    if (!['v2', 'v3'].includes(this.opts.algorithm)) throw new Error(`Unknown Mem0 algorithm: ${this.opts.algorithm}`);
    this.embedder = getEmbedder(this.opts.embedder);
    this.memories = new Map(); // id -> { id, text, scope, vector, hash, attributed_to, linked_to, entities, created_turn, updated_turn }
    this.entities = new Map(); // scopeKey|entity -> { text, scope, vector, memoryIds: Set }
    this.nextId = 1;
    this.llmCalls = 0;
  }

  /** Memories visible in a scope, oldest first (vectors left out). */
  getAll(scope) {
    const s = cleanScope(scope);
    return [...this.memories.values()].filter((m) => inScope(m, s)).map(({ vector, ...m }) => m);
  }

  async #ask(system, prompt) {
    this.llmCalls += 1;
    return parseJsonReply(await this.llm({ system, prompt }));
  }

  async #vectors(texts) { return this.embedder.embed(texts); }

  #emitWrite(turn, op, memory, extra = {}) {
    const entry = { op, memory_id: memory.id, text: memory.text, ...extra };
    this.trace.emit('write', turn, {
      architecture: ARCHITECTURE, algorithm: this.opts.algorithm, ...entry,
      scope: memory.scope, chars: memory.text.length, store_size: this.memories.size,
    });
    return entry;
  }

  #newMemory(text, scope, vector, turn, extra = {}) {
    const memory = {
      id: `m${this.nextId++}`, text, scope, vector, hash: md5(text),
      created_turn: turn, updated_turn: turn, ...extra,
    };
    this.memories.set(memory.id, memory);
    return memory;
  }

  /** Semantic ranking of memories in scope (highest first). */
  #semantic(queryVector, scope) {
    return [...this.memories.values()]
      .filter((m) => inScope(m, scope))
      .map((m) => ({ memory: m, score: cosine(queryVector, m.vector) }))
      .sort((a, b) => b.score - a.score);
  }

  /* ------------------------------------------------------------- search */

  /**
   * Retrieval for the agent's next reply: the memories injected into context.
   * Records a `read` event; `describe(hits)` may add fields to its payload
   * (the simulator uses it to attach the context-window breakdown).
   * Returns [{ id, text, score, parts }].
   */
  async search(query, { scope, turn = null, limit = this.opts.recallLimit, describe = null } = {}) {
    const s = cleanScope(scope);
    const [q] = await this.#vectors([query]);
    const semantic = this.#semantic(q, s).filter((r) => r.score >= this.opts.threshold);

    let hits;
    if (this.opts.algorithm === 'v2') {
      hits = semantic.slice(0, limit).map(({ memory, score }) => ({ id: memory.id, text: memory.text, score: round(score), parts: { semantic: round(score) } }));
    } else {
      const bm25 = bm25Scores(query, semantic.map((r) => r.memory));
      const boosts = this.opts.entities ? await this.#entityBoosts(query, s) : new Map();
      const maxPossible = 1 + (bm25.size ? 1 : 0) + (boosts.size ? ENTITY_BOOST_WEIGHT : 0);
      hits = semantic.map(({ memory, score }) => {
        const parts = { semantic: round(score), bm25: round(bm25.get(memory.id) ?? 0), entity: round(boosts.get(memory.id) ?? 0) };
        return { id: memory.id, text: memory.text, score: round(Math.min((parts.semantic + parts.bm25 + parts.entity) / maxPossible, 1)), parts };
      }).sort((a, b) => b.score - a.score).slice(0, limit);
    }

    this.trace.emit('read', turn, {
      architecture: ARCHITECTURE, algorithm: this.opts.algorithm, query, scope: s, hits,
      tokens: hits.reduce((n, h) => n + approxTokens(h.text), 0),
      ...(describe ? describe(hits) : {}),
    });
    return hits;
  }

  /** mem0 v3 entity boost: query entities matched against the entity store. */
  async #entityBoosts(query, scope) {
    const boosts = new Map();
    const queryEntities = extractEntities(query).slice(0, 8);
    const stored = [...this.entities.values()].filter((e) => inScope(e, scope));
    if (!queryEntities.length || !stored.length) return boosts;
    const vectors = await this.#vectors(queryEntities);
    for (const v of vectors) {
      for (const e of stored) {
        const sim = cosine(v, e.vector);
        if (sim < ENTITY_MATCH_MIN) continue;
        const countWeight = 1 / (1 + 1e-3 * (Math.max(e.memoryIds.size, 1) - 1) ** 2);
        for (const id of e.memoryIds) boosts.set(id, Math.max(boosts.get(id) ?? 0, sim * ENTITY_BOOST_WEIGHT * countWeight));
      }
    }
    return boosts;
  }

  async #linkEntities(memory) {
    const names = extractEntities(memory.text);
    const scopeKey = JSON.stringify(memory.scope);
    const fresh = names.filter((n) => !this.entities.has(`${scopeKey}|${n.toLowerCase()}`));
    const vectors = await this.#vectors(fresh);
    fresh.forEach((n, i) => this.entities.set(`${scopeKey}|${n.toLowerCase()}`, { text: n, scope: memory.scope, vector: vectors[i], memoryIds: new Set() }));
    for (const n of names) this.entities.get(`${scopeKey}|${n.toLowerCase()}`).memoryIds.add(memory.id);
    return names;
  }

  /* ------------------------------------------------- hand-over (switch mid-run) */

  export() {
    return [...this.memories.values()].map((m) => ({ text: m.text, scope: m.scope }));
  }

  /** Loads exported items as memories, without LLM calls. */
  async seed(items, turn = null) {
    const vectors = await this.#vectors(items.map((i) => i.text));
    items.forEach(({ text, scope }, i) => {
      const memory = this.#newMemory(text, cleanScope(scope), vectors[i], turn, { attributed_to: 'user', linked_to: [] });
      memory.entities = [];
      this.#emitWrite(turn, 'add', memory, { reason: 'handover' });
    });
  }

  /* ---------------------------------------------------------------- add */

  /**
   * Mem0's add(): turn an exchange into memories.
   * messages: [{ role: 'user' | 'assistant', text }]
   * Returns the applied operations [{ op, memory_id, text, ... }].
   */
  async add(messages, { scope, turn = null } = {}) {
    const s = cleanScope(scope);
    return this.opts.algorithm === 'v2' ? this.#addV2(messages, s, turn) : this.#addV3(messages, s, turn);
  }

  async #addV3(messages, s, turn) {
    const exchange = messages.map((m) => `${m.role}: ${m.text}`).join('\n');
    const [q] = await this.#vectors([exchange]);
    const existing = this.#semantic(q, s).slice(0, this.opts.existingLimit).map((r) => r.memory);
    const shown = existing.map((m, i) => ({ id: String(i), text: m.text }));

    const reply = await this.#ask(ADDITIVE_SYSTEM,
      `## Existing Memories\n${JSON.stringify(shown)}\n\n## New Messages\n${exchange}\n\n## Current Date\n${new Date().toISOString().slice(0, 10)}\n\n# Output:`);
    const extracted = (Array.isArray(reply.memory) ? reply.memory : [])
      .filter((m) => m && typeof m.text === 'string' && m.text.trim());

    const known = new Set([...this.memories.values()].filter((m) => inScope(m, s)).map((m) => m.hash));
    const fresh = [];
    let duplicates = 0;
    for (const m of extracted) {
      const text = m.text.trim();
      if (known.has(md5(text))) { duplicates++; continue; }
      known.add(md5(text));
      fresh.push({ ...m, text });
    }
    this.trace.emit('extract', turn, {
      architecture: ARCHITECTURE, algorithm: 'v3', facts: extracted.map((m) => m.text.trim()),
      existing_shown: shown.length, duplicates, scope: s,
    });

    const vectors = await this.#vectors(fresh.map((m) => m.text));
    const applied = [];
    for (const [i, m] of fresh.entries()) {
      const linked = (Array.isArray(m.linked_memory_ids) ? m.linked_memory_ids : [])
        .map((id) => existing[Number(id)]?.id).filter(Boolean);
      const memory = this.#newMemory(m.text, s, vectors[i], turn, {
        attributed_to: m.attributed_to === 'assistant' ? 'assistant' : 'user', linked_to: linked,
      });
      memory.entities = this.opts.entities ? await this.#linkEntities(memory) : [];
      applied.push(this.#emitWrite(turn, 'add', memory, {
        attributed_to: memory.attributed_to, linked_to: linked, entities: memory.entities,
      }));
    }
    return applied;
  }

  async #addV2(messages, s, turn) {
    const conversation = messages.map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.text}`).join('\n');

    // 1. extract
    const extracted = await this.#ask(EXTRACT_SYSTEM, `Conversation:\n${conversation}`);
    const facts = (Array.isArray(extracted.facts) ? extracted.facts : [])
      .filter((f) => typeof f === 'string' && f.trim())
      .map((f) => f.trim());
    this.trace.emit('extract', turn, { architecture: ARCHITECTURE, algorithm: 'v2', facts, scope: s });
    if (!facts.length) return [];

    // 2. candidates: the closest existing memories for every fact, deduplicated
    const factVectors = await this.#vectors(facts);
    const candidates = new Map();
    for (const v of factVectors) {
      for (const { memory } of this.#semantic(v, s).slice(0, this.opts.candidateLimit)) candidates.set(memory.id, memory);
    }
    const tempIds = [...candidates.keys()];
    const shown = tempIds.map((id, i) => ({ id: String(i), text: candidates.get(id).text }));

    // 3. decide (skipped when there is nothing to compare against: every fact is new)
    let decisions;
    if (!shown.length) {
      decisions = facts.map((text) => ({ id: 'new', text, event: 'ADD' }));
    } else {
      const reply = await this.#ask(DECIDE_SYSTEM,
        `Existing memories:\n${JSON.stringify(shown, null, 2)}\n\nNew facts:\n${JSON.stringify(facts, null, 2)}`);
      decisions = Array.isArray(reply.memory) ? reply.memory : [];
    }

    // 4. apply
    const applied = [];
    for (const d of decisions) {
      const event = String(d.event ?? '').toUpperCase();
      const text = typeof d.text === 'string' ? d.text.trim() : '';
      const target = /^\d+$/.test(String(d.id)) ? candidates.get(tempIds[Number(d.id)]) : undefined;

      if (event === 'ADD' || (event === 'UPDATE' && !target)) {
        if (!text) continue;
        const [vector] = await this.#vectors([text]);
        applied.push(this.#emitWrite(turn, 'add', this.#newMemory(text, s, vector, turn)));
      } else if (event === 'UPDATE' && text && text !== target.text) {
        const old = target.text;
        const [vector] = await this.#vectors([text]);
        Object.assign(target, { text, vector, hash: md5(text), updated_turn: turn });
        applied.push(this.#emitWrite(turn, 'update', target, { old_text: old }));
      } else if (event === 'DELETE' && target) {
        this.memories.delete(target.id);
        applied.push(this.#emitWrite(turn, 'delete', target));
      }
      // NONE, or anything unparseable: no change, nothing recorded
    }
    return applied;
  }
}
