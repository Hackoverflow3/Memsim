// A-MEM, simulated: agentic memory as linked, self-rewriting notes
// (Xu et al., 2025).
//
//   add      the LLM writes a note for the exchange (content, keywords, tags,
//            context), links it to related existing notes, and may rewrite
//            those neighbours' context and tags ("memory evolution").
//   search   semantic match over notes, plus the notes they link to (one hop).
//
// A-MEM has no scoping model: there is one note store. Each note remembers who
// it came from (shown in the trace), but search never filters on it, so one
// user's notes can surface for another. That is the point of including it.

import { BaseMemory, round3 } from './base.mjs';

export const ARCHITECTURE = 'a-mem';

const NOTE_SYSTEM = `You manage an agentic memory of linked notes (A-MEM). For the new exchange:
1. Write one note: "content" (the memorable information as standalone sentences), "keywords" (3-6), "tags" (2-4), and "context" (one sentence on what this note is about).
2. From the related existing notes (listed with ids), choose which the new note should link to.
3. Memory evolution: if the new note changes how a related note should be understood, give that note an updated "context" and/or "tags".
If nothing in the exchange is worth remembering, return {"note": null}.
Return ONLY JSON: {"note": {"content": "...", "keywords": ["..."], "tags": ["..."], "context": "..."}, "links": ["0"], "evolve": [{"id": "0", "context": "...", "tags": ["..."]}]}`;

export class AMemMemory extends BaseMemory {
  constructor(args) {
    super({ ...args, name: ARCHITECTURE, scopeKeys: [], defaults: { neighbours: 4, recallLimit: 4 } });
    this.notes = []; // { id, text, keywords, tags, context, links: Set, scope (owner), vector }
  }

  async add(messages, { scope, turn = null } = {}) {
    const owner = { ...(scope ?? {}) };
    const exchange = messages.map((m) => `${m.role}: ${m.text}`).join('\n');
    const [q] = await this.vectors([exchange]);
    const near = this.rank(q, this.notes, -1).slice(0, this.opts.neighbours).map((r) => r.item);
    const shown = near.map((n, i) => ({ id: String(i), content: n.text, context: n.context, tags: n.tags }));

    const reply = await this.ask(NOTE_SYSTEM, `## Related existing notes\n${JSON.stringify(shown)}\n\n## New exchange\n${exchange}`);
    const n = reply.note;
    if (!n || typeof n.content !== 'string' || !n.content.trim()) { this.emitExtract(turn, [], { scope: owner }); return []; }
    this.emitExtract(turn, [n.content.trim()], { scope: owner, keywords: n.keywords ?? [] });

    const [vector] = await this.vectors([n.content.trim()]);
    const note = {
      id: this.newId('n'), text: n.content.trim(), keywords: (n.keywords ?? []).map(String), tags: (n.tags ?? []).map(String),
      context: String(n.context ?? ''), links: new Set(), scope: owner, vector,
    };
    for (const id of reply.links ?? []) {
      const other = near[Number(id)];
      if (other) { note.links.add(other.id); other.links.add(note.id); }
    }
    this.notes.push(note);
    this.memories.set(note.id, note);
    const applied = [this.emitWrite(turn, { op: 'add', memory_id: note.id, text: note.text, scope: owner, tags: note.tags, links: [...note.links] })];

    for (const ev of reply.evolve ?? []) {
      const other = near[Number(ev.id)];
      if (!other) continue;
      const before = `${other.context} [${other.tags.join(', ')}]`;
      if (typeof ev.context === 'string' && ev.context.trim()) other.context = ev.context.trim();
      if (Array.isArray(ev.tags) && ev.tags.length) other.tags = ev.tags.map(String);
      const after = `${other.context} [${other.tags.join(', ')}]`;
      if (after !== before) applied.push(this.emitWrite(turn, { op: 'update', memory_id: other.id, text: other.text, old_text: before, evolved: after, scope: other.scope, reason: 'memory evolution' }));
    }
    return applied;
  }

  async search(query, { scope, turn = null, describe = null } = {}) {
    const [q] = await this.vectors([query]);
    const direct = this.rank(q, this.notes).slice(0, this.opts.recallLimit);
    const seen = new Set(direct.map((r) => r.item.id));
    const linked = [];
    for (const { item } of direct) {
      for (const id of item.links) {
        if (seen.has(id)) continue;
        seen.add(id);
        const other = this.memories.get(id);
        if (other) linked.push({ id: other.id, text: other.text, score: 0, via: item.id, owner: other.scope });
      }
    }
    const hits = [
      ...direct.map(({ item, score }) => ({ id: item.id, text: item.text, score: round3(score), owner: item.scope })),
      ...linked.slice(0, 2),
    ];
    this.emitRead(turn, { query, scope: { ...(scope ?? {}) }, hits, describe, extra: { unscoped: true } });
    return hits;
  }

  async seed(items, turn = null) {
    for (const { text, scope } of items) {
      const [vector] = await this.vectors([text]);
      const note = { id: this.newId('n'), text, keywords: [], tags: ['handover'], context: 'Handed over from another architecture.', links: new Set(), scope: { ...(scope ?? {}) }, vector };
      this.notes.push(note);
      this.memories.set(note.id, note);
      this.emitWrite(turn, { op: 'add', memory_id: note.id, text, scope: note.scope, reason: 'handover' });
    }
  }
}
