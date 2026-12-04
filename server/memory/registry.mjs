// The memory architectures memsim can run, keyed by the id stored in runs.architecture.

import { Mem0Memory } from './mem0.mjs';
import { RealMem0Memory } from './mem0-real.mjs';
import { TieredFilesMemory } from './tiered-files.mjs';
import { GraphitiMemory } from './graphiti.mjs';
import { CogneeMemory } from './cognee.mjs';
import { AMemMemory } from './amem.mjs';
import { HybridMemory } from './hybrid.mjs';

export const ARCHITECTURES = {
  'tiered-files': {
    name: 'Tiered files', kind: 'files',
    summary: 'MemGPT / Letta pattern: MEMORY.md loaded every turn up to a character cap, session logs read on demand, periodic distill.',
    scopes: 'user + agent (not chat)',
    create: (args) => new TieredFilesMemory(args),
  },
  mem0: {
    name: 'Mem0', kind: 'vector',
    summary: 'Facts extracted per exchange into a scoped vector store. v3: additive with entity linking and hybrid search; v2: add / update / delete. Also runs the real mem0ai library.',
    scopes: 'user + agent + chat',
    engines: ['simulated', 'real'],
    create: (args) => (args.options?.engine === 'real' ? RealMem0Memory.create(args) : new Mem0Memory(args)),
  },
  graphiti: {
    name: 'Zep / Graphiti', kind: 'temporal graph',
    summary: 'Entities and dated edges; contradicted facts expire instead of being overwritten; new edges become searchable after an ingestion lag.',
    scopes: 'one group (user)',
    create: (args) => new GraphitiMemory(args),
  },
  cognee: {
    name: 'Cognee', kind: 'graph + vector',
    summary: 'Chunks plus knowledge-graph triplets in one shared knowledge base every agent of a user queries.',
    scopes: 'user only (shared by agents and chats)',
    create: (args) => new CogneeMemory(args),
  },
  'a-mem': {
    name: 'A-MEM', kind: 'linked notes',
    summary: 'Research pattern: notes with keywords and tags that link to and rewrite each other. No scoping model.',
    scopes: 'none',
    create: (args) => new AMemMemory(args),
  },
  hybrid: {
    name: 'Hybrid', kind: 'files + index',
    summary: 'A small capped MEMORY.md in front for control, a scoped fact index behind it for scale. Often the best default.',
    scopes: 'user + agent + chat',
    create: (args) => new HybridMemory(args),
  },
};

export const ARCHITECTURE_IDS = Object.keys(ARCHITECTURES);

/** Builds an architecture instance (always awaitable: the real Mem0 loads asynchronously). */
export async function createMemory(id, args) {
  const arch = ARCHITECTURES[id];
  if (!arch) throw new Error(`Unknown architecture: ${id}`);
  return arch.create(args);
}

export function listArchitectures() {
  return ARCHITECTURE_IDS.map((id) => {
    const { name, kind, summary, scopes, engines = ['simulated'] } = ARCHITECTURES[id];
    return { id, name, kind, summary, scopes, engines };
  });
}
