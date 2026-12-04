// Zep / Graphiti, simulated: a temporal knowledge graph.
//
//   add      each exchange is an episode; the LLM extracts entities and edges
//            (subject -relation-> object, with the fact as a sentence). An
//            edge that contradicts an existing one does not overwrite it: the
//            old edge gets `invalid_at` (it expires) and stays in the graph.
//   lag      ingestion runs in the background in Graphiti, so a new edge is
//            only searchable `lag` turns after it was written (default 1).
//            Reads report what was still pending; this is the "write to
//            readable" cost the idea doc calls out.
//   search   semantic match over the currently valid, already ingested
//            edges, plus edges of entities named in the query.
//
// Graphiti partitions by group_id: here the group is the user (or the agent,
// or the run, whichever the scope names first). One group per user.

import { BaseMemory, round3 } from './base.mjs';
import { cosine } from './embed.mjs';

export const ARCHITECTURE = 'graphiti';

const EXTRACT_SYSTEM = `You build a temporal knowledge graph from a conversation episode, the way Zep / Graphiti does.

Extract the entities (people, organisations, projects, products, places, dates, systems) and the relationships between them as edges. Each edge has a "source" entity, a short snake_case "relation", a "target" entity, and "fact": one standalone sentence stating it.
Some existing edges are listed with ids. If the new episode makes one of them no longer true (for example a plan, owner, status or date changed), list its id in "invalidate" and add the new edge. Do not re-add edges that already exist unchanged.

Return ONLY JSON:
{"entities": ["Acme", "Pro plan"], "edges": [{"source": "Acme", "relation": "on_plan", "target": "Pro plan", "fact": "Acme is on the Pro plan."}], "invalidate": ["2"]}`;

export class GraphitiMemory extends BaseMemory {
  constructor(args) {
    super({ ...args, name: ARCHITECTURE, scopeKeys: ['user_id', 'agent_id', 'run_id'], defaults: { lag: 1, recallLimit: 5, existingLimit: 12 } });
    this.edges = [];            // { id, source, relation, target, text, scope, vector, valid_at, invalid_at, readable_from }
    this.entities = new Map();  // group|name -> { name, scope }
    this.turn = 0;
  }

  /** Graphiti has a single partition key: group_id. */
  scope(scope) {
    const s = super.scope(scope);
    const [key] = Object.keys(s);
    return { [key]: s[key] };
  }

  #group(scope) { return this.edges.filter((e) => e.scope && JSON.stringify(e.scope) === JSON.stringify(scope)); }

  async add(messages, { scope, turn = null } = {}) {
    const s = this.scope(scope);
    this.turn = turn ?? this.turn;
    const episode = messages.map((m) => `${m.role}: ${m.text}`).join('\n');
    const [q] = await this.vectors([episode]);
    const existing = this.rank(q, this.#group(s).filter((e) => e.invalid_at == null), -1).slice(0, this.opts.existingLimit).map((r) => r.item);
    const shown = existing.map((e, i) => ({ id: String(i), fact: e.text }));

    const reply = await this.ask(EXTRACT_SYSTEM, `## Existing edges\n${JSON.stringify(shown)}\n\n## Episode\n${episode}`);
    const edges = (reply.edges ?? []).filter((e) => e && typeof e.fact === 'string' && e.fact.trim());
    this.emitExtract(turn, edges.map((e) => e.fact.trim()), { scope: s, entities: (reply.entities ?? []).filter((x) => typeof x === 'string') });

    // expire contradicted edges (kept, never deleted)
    for (const id of reply.invalidate ?? []) {
      const old = existing[Number(id)];
      if (!old || old.invalid_at != null) continue;
      old.invalid_at = turn;
      this.memories.delete(old.id);
      this.emitWrite(turn, { op: 'expire', memory_id: old.id, text: old.text, scope: s, valid_at: old.valid_at, invalid_at: turn });
    }

    const known = new Set(this.#group(s).filter((e) => e.invalid_at == null).map((e) => e.text.toLowerCase()));
    const fresh = edges.filter((e) => !known.has(e.fact.trim().toLowerCase()));
    const vectors = await this.vectors(fresh.map((e) => e.fact.trim()));
    const applied = [];
    for (const [i, e] of fresh.entries()) {
      for (const name of [e.source, e.target]) if (name) this.entities.set(`${JSON.stringify(s)}|${String(name).toLowerCase()}`, { name: String(name), scope: s });
      const edge = {
        id: this.newId('e'), source: String(e.source ?? ''), relation: String(e.relation ?? 'related_to'), target: String(e.target ?? ''),
        text: e.fact.trim(), scope: s, vector: vectors[i], valid_at: turn, invalid_at: null, readable_from: (turn ?? 0) + this.opts.lag,
      };
      this.edges.push(edge);
      this.memories.set(edge.id, edge);
      applied.push(this.emitWrite(turn, {
        op: 'add', memory_id: edge.id, text: edge.text, scope: s, edge: `${edge.source} -${edge.relation}-> ${edge.target}`,
        valid_at: turn, readable_from: edge.readable_from,
      }));
    }
    return applied;
  }

  async search(query, { scope, turn = null, describe = null } = {}) {
    const s = this.scope(scope);
    const now = turn ?? this.turn;
    const valid = this.#group(s).filter((e) => e.invalid_at == null);
    const ready = valid.filter((e) => e.readable_from <= now);
    const pending = valid.length - ready.length;

    const [q] = await this.vectors([query]);
    const named = new Set([...this.entities.values()].filter((en) => JSON.stringify(en.scope) === JSON.stringify(s) && query.toLowerCase().includes(en.name.toLowerCase())).map((en) => en.name.toLowerCase()));
    const scored = ready.map((e) => {
      const semantic = cosine(q, e.vector);
      const boost = named.has(e.source.toLowerCase()) || named.has(e.target.toLowerCase()) ? 0.15 : 0;
      return { e, score: round3(Math.min(semantic + boost, 1)) };
    }).filter((r) => r.score >= this.opts.threshold).sort((a, b) => b.score - a.score).slice(0, this.opts.recallLimit);

    const hits = scored.map(({ e, score }) => ({ id: e.id, text: e.text, score, edge: `${e.source} -${e.relation}-> ${e.target}`, valid_at: e.valid_at }));
    this.emitRead(turn, { query, scope: s, hits, describe, extra: { pending_edges: pending, lag_turns: this.opts.lag } });
    return hits;
  }

  async seed(items, turn = null) {
    for (const { text, scope } of items) {
      const s = this.scope(scope);
      const [vector] = await this.vectors([text]);
      const edge = { id: this.newId('e'), source: 'handover', relation: 'states', target: 'fact', text, scope: s, vector, valid_at: 0, invalid_at: null, readable_from: 0 };
      this.edges.push(edge);
      this.memories.set(edge.id, edge);
      this.emitWrite(turn, { op: 'add', memory_id: edge.id, text, scope: s, reason: 'handover' });
    }
  }
}
