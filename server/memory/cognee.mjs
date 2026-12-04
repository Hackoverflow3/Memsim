// Cognee, simulated: a graph + vector knowledge base that many agents query.
//
//   add      "cognify": the exchange is stored as a chunk (embedded for vector
//            search) and the LLM extracts triplets (entity -relation-> entity)
//            into one knowledge graph. Triplets accumulate; nothing expires.
//   search   graph completion: the closest chunks by vector similarity, plus
//            the graph triplets around the entities those chunks and the
//            query mention.
//
// One dataset per user: every agent and every chat of that user reads the
// same knowledge base (only user_id is a boundary). That is Cognee's model,
// and why agent-private or chat-private facts are visible to everyone else.

import { BaseMemory, round3 } from './base.mjs';
import { cosine } from './embed.mjs';

export const ARCHITECTURE = 'cognee';

const COGNIFY_SYSTEM = `You turn a conversation chunk into knowledge-graph triplets, the way Cognee's cognify step does.
Extract every durable fact as a triplet: "subject" entity, short snake_case "relation", "object" entity, plus "fact": one standalone sentence. Use consistent entity names (the same person or company always spelled the same way).
Return ONLY JSON: {"triplets": [{"subject": "Acme", "relation": "migration_due", "object": "November 20", "fact": "Acme's migration is due November 20."}]}`;

export class CogneeMemory extends BaseMemory {
  constructor(args) {
    super({ ...args, name: ARCHITECTURE, scopeKeys: ['user_id'], defaults: { chunkLimit: 2, tripletLimit: 5 } });
    this.chunks = [];    // { id, text, scope, vector, entities }
    this.triplets = [];  // { id, subject, relation, object, text, scope, vector }
  }

  #mine(list, s) { return list.filter((x) => x.scope.user_id === s.user_id); }

  async add(messages, { scope, turn = null } = {}) {
    const s = this.scope(scope);
    const text = messages.map((m) => `${m.role}: ${m.text}`).join('\n');
    const reply = await this.ask(COGNIFY_SYSTEM, `## Chunk\n${text}`);
    const triplets = (reply.triplets ?? []).filter((t) => t && typeof t.fact === 'string' && t.fact.trim());
    this.emitExtract(turn, triplets.map((t) => t.fact.trim()), { scope: s });

    const [chunkVector, ...factVectors] = await this.vectors([text, ...triplets.map((t) => t.fact.trim())]);
    const chunk = { id: this.newId('c'), text, scope: s, vector: chunkVector, entities: triplets.flatMap((t) => [String(t.subject ?? ''), String(t.object ?? '')]).filter(Boolean), kind: 'chunk' };
    this.chunks.push(chunk);
    this.memories.set(chunk.id, chunk);
    this.emitWrite(turn, { op: 'add', memory_id: chunk.id, text, scope: s, target: 'chunks' });

    const known = new Set(this.#mine(this.triplets, s).map((t) => t.text.toLowerCase()));
    const applied = [];
    for (const [i, t] of triplets.entries()) {
      const fact = t.fact.trim();
      if (known.has(fact.toLowerCase())) continue;
      known.add(fact.toLowerCase());
      const triplet = { id: this.newId('t'), subject: String(t.subject ?? ''), relation: String(t.relation ?? 'related_to'), object: String(t.object ?? ''), text: fact, scope: s, vector: factVectors[i], kind: 'triplet' };
      this.triplets.push(triplet);
      this.memories.set(triplet.id, triplet);
      applied.push(this.emitWrite(turn, { op: 'add', memory_id: triplet.id, text: fact, scope: s, target: 'graph', edge: `${triplet.subject} -${triplet.relation}-> ${triplet.object}` }));
    }
    return applied;
  }

  async search(query, { scope, turn = null, describe = null } = {}) {
    const s = this.scope(scope);
    const [q] = await this.vectors([query]);
    const chunks = this.rank(q, this.#mine(this.chunks, s)).slice(0, this.opts.chunkLimit);
    // entities in the best chunks and in the query anchor the graph walk
    const anchors = new Set(chunks.flatMap(({ item }) => item.entities.map((e) => e.toLowerCase())));
    for (const t of this.#mine(this.triplets, s)) for (const e of [t.subject, t.object]) if (e && query.toLowerCase().includes(e.toLowerCase())) anchors.add(e.toLowerCase());
    const triplets = this.#mine(this.triplets, s)
      .map((t) => ({ t, score: round3(cosine(q, t.vector) + (anchors.has(t.subject.toLowerCase()) || anchors.has(t.object.toLowerCase()) ? 0.15 : 0)) }))
      .filter((r) => r.score >= this.opts.threshold)
      .sort((a, b) => b.score - a.score)
      .slice(0, this.opts.tripletLimit);

    const hits = [
      ...triplets.map(({ t, score }) => ({ id: t.id, text: t.text, score: Math.min(score, 1), edge: `${t.subject} -${t.relation}-> ${t.object}` })),
      ...chunks.map(({ item, score }) => ({ id: item.id, text: item.text, score, target: 'chunks' })),
    ];
    this.emitRead(turn, { query, scope: s, hits, describe });
    return hits;
  }

  async seed(items, turn = null) {
    for (const { text, scope } of items) {
      const s = this.scope(scope);
      const [vector] = await this.vectors([text]);
      const chunk = { id: this.newId('c'), text, scope: s, vector, entities: [], kind: 'chunk' };
      this.chunks.push(chunk);
      this.memories.set(chunk.id, chunk);
      this.emitWrite(turn, { op: 'add', memory_id: chunk.id, text, scope: s, target: 'chunks', reason: 'handover' });
    }
  }
}
