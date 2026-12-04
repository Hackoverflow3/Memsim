// Mem0, real: drives the actual mem0ai library (3.x, open-source Memory class)
// and records the same trace events as the simulated version, so the two can
// be compared turn by turn.
//
// No API keys: Mem0's "langchain" providers accept any object with the right
// methods, so its LLM is Claude through this machine's Claude Code login and
// its embedder is the local all-MiniLM-L6-v2 model. The vector store is
// Mem0's in-memory store, history is off.
//
// What the library hides, we capture at the seams: the extraction LLM call is
// observed to record an `extract` event, and add() results become `write`
// events. Search hits come straight from Memory.search().

import { getEmbedder } from './embed.mjs';
import { ARCHITECTURE, approxTokens, cleanScope } from './mem0.mjs';
import { parseJsonReply } from '../llm.mjs';

const roleOf = (m) => m.getType?.() ?? m._getType?.() ?? m.role;

export class RealMem0Memory {
  /** Use RealMem0Memory.create(): the library loads asynchronously. */
  constructor({ llm, trace, options = {} }) {
    this.llm = llm;
    this.trace = trace;
    this.opts = { recallLimit: 5, threshold: 0.1, ...options };
    this.memories = new Map(); // mirror of what the library holds: id -> { id, text, scope, created_turn }
    this.llmCalls = 0;
    this.turn = null;
    this.scope = null;
    this.lastExtracted = [];
  }

  static async create(args) {
    const self = new RealMem0Memory(args);
    let Memory;
    try {
      ({ Memory } = await import('mem0ai/oss'));
    } catch (err) {
      throw new Error(`The real Mem0 library could not be loaded (${err.message.split('\n')[0]}). Run npm install.`);
    }
    const embedder = getEmbedder('semantic');
    const claude = {
      model: 'claude (subscription)',
      invoke: async (messages) => {
        const system = messages.filter((m) => roleOf(m) === 'system').map((m) => m.content).join('\n\n');
        const prompt = messages.filter((m) => roleOf(m) !== 'system').map((m) => m.content).join('\n\n');
        self.llmCalls += 1;
        const content = await self.llm({ system: system || 'You are a helpful assistant.', prompt: `${prompt}\n\nRespond with JSON only.` });
        try { self.lastExtracted = (parseJsonReply(content).memory ?? []).map((m) => m.text).filter(Boolean); } catch { self.lastExtracted = []; }
        return { content };
      },
    };
    self.lib = new Memory({
      embedder: { provider: 'langchain', config: { model: { embedQuery: async (t) => (await embedder.embed([t]))[0], embedDocuments: (ts) => embedder.embed(ts) } } },
      vectorStore: { provider: 'memory', config: { collectionName: `memsim-${args.trace.runId}`, dimension: 384, dbPath: ':memory:' } },
      llm: { provider: 'langchain', config: { model: claude } },
      disableHistory: true,
    });
    return self;
  }

  getAll(scope) {
    const s = cleanScope(scope);
    return [...this.memories.values()].filter((m) => Object.entries(s).every(([k, v]) => m.scope[k] === v));
  }

  export() {
    return [...this.memories.values()].map((m) => ({ text: m.text, scope: m.scope }));
  }

  /** Stores exported items verbatim through the library (infer: false, no LLM call). */
  async seed(items, turn = null) {
    for (const { text, scope } of items) {
      const s = cleanScope(scope);
      const { results } = await this.lib.add([{ role: 'user', content: text }], { userId: s.user_id, agentId: s.agent_id, runId: s.run_id, infer: false });
      for (const r of results ?? []) {
        this.memories.set(r.id, { id: r.id, text: r.memory, scope: s, created_turn: turn });
        this.trace.emit('write', turn, { architecture: ARCHITECTURE, algorithm: 'real', op: 'add', memory_id: r.id, text: r.memory, scope: s, reason: 'handover', chars: (r.memory ?? '').length, store_size: this.memories.size });
      }
    }
  }

  async search(query, { scope, turn = null, limit = this.opts.recallLimit, describe = null } = {}) {
    const s = cleanScope(scope);
    const { results } = await this.lib.search(query, { filters: s, topK: limit, threshold: this.opts.threshold });
    const hits = results.map((r) => ({ id: r.id, text: r.memory, score: Math.round((r.score ?? 0) * 1000) / 1000 }));
    this.trace.emit('read', turn, {
      architecture: ARCHITECTURE, algorithm: 'real', query, scope: s, hits,
      tokens: hits.reduce((n, h) => n + approxTokens(h.text), 0),
      ...(describe ? describe(hits) : {}),
    });
    return hits;
  }

  async add(messages, { scope, turn = null } = {}) {
    const s = cleanScope(scope);
    this.lastExtracted = [];
    const { results } = await this.lib.add(messages.map((m) => ({ role: m.role, content: m.text })), {
      userId: s.user_id, agentId: s.agent_id, runId: s.run_id,
    });
    this.trace.emit('extract', turn, { architecture: ARCHITECTURE, algorithm: 'real', facts: this.lastExtracted, scope: s });
    const applied = [];
    for (const r of results ?? []) {
      const op = String(r.metadata?.event ?? r.event ?? 'ADD').toLowerCase();
      if (op === 'add') this.memories.set(r.id, { id: r.id, text: r.memory, scope: s, created_turn: turn });
      if (op === 'delete') this.memories.delete(r.id);
      const entry = { op, memory_id: r.id, text: r.memory };
      applied.push(entry);
      this.trace.emit('write', turn, {
        architecture: ARCHITECTURE, algorithm: 'real', ...entry, scope: s,
        chars: (r.memory ?? '').length, store_size: this.memories.size,
      });
    }
    return applied;
  }
}
