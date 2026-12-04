// Run a scenario through a memory architecture and record the trace.
//
//   node server/memory/cli.mjs scenarios/cold-handoff.json
//   node server/memory/cli.mjs <scenario.json> [--architecture mem0|tiered-files|graphiti|cognee|a-mem|hybrid]
//        [--engine simulated|real] [--algorithm v3|v2] [--embedder semantic|lexical] [--cap tokens]
//        [--switch-at turn --switch-to architecture] [--contracts file.yaml] [--db db/memsim.db] [--model id]
//
// The LLM steps run on Claude through this machine's Claude Code login (one
// call per exchange with v3, up to two with v2), so a run takes a minute or
// so; the recorded trace can then be replayed for free.

import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { askClaude, DEFAULT_MODEL } from '../llm.mjs';
import { openTraceDb, formatEvent } from './trace.mjs';
import { runScenario } from './simulate.mjs';
import { checkContracts } from './contracts.mjs';
import { readTrace } from './trace.mjs';
import { ARCHITECTURES } from './registry.mjs';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    db: { type: 'string', default: 'db/memsim.db' },
    model: { type: 'string', default: DEFAULT_MODEL },
    architecture: { type: 'string', default: 'mem0' },
    engine: { type: 'string', default: 'simulated' },
    'switch-at': { type: 'string' },
    'switch-to': { type: 'string' },
    contracts: { type: 'string' },
    algorithm: { type: 'string', default: 'v3' },
    embedder: { type: 'string', default: 'semantic' },
    cap: { type: 'string' },
  },
});
if (!positionals[0]) {
  console.error('usage: node server/memory/cli.mjs <scenario.json> [--architecture id] [--engine simulated|real] [--algorithm v3|v2] [--embedder semantic|lexical] [--cap tokens] [--switch-at turn --switch-to id] [--contracts file.yaml] [--db path] [--model id]');
  process.exit(1);
}

const scenario = JSON.parse(readFileSync(positionals[0], 'utf8'));
const db = openTraceDb(values.db);
const llm = ({ system, prompt }) => askClaude({ system, prompt, model: values.model });
const options = {
  architecture: values.architecture, engine: values.engine, embedder: values.embedder, model: values.model,
  ...(values.architecture === 'mem0' ? { algorithm: values.algorithm } : {}),
  ...(values['switch-to'] ? { switch: { at: Number(values['switch-at'] ?? 2), to: values['switch-to'] } } : {}),
  ...(values.cap ? { budget: { cap: Number(values.cap) } } : {}),
};

const label = values.engine === 'real' ? 'mem0ai library' : `${ARCHITECTURES[values.architecture]?.name ?? values.architecture}${values.architecture === 'mem0' ? ` ${values.algorithm}` : ''} (simulated)`;
console.log(`${label} · ${scenario.name} · ${scenario.turns.filter((t) => t.role).length} turns · ${values.model}\n`);
const started = Date.now();
const { runId, memory, summary } = await runScenario({ db, llm, scenario, options, onEvent: (e) => console.log(formatEvent(e)) });

const scopes = [...new Set([...memory.memories.values()].map((m) => JSON.stringify(m.scope ?? {})))];
console.log(`\nfinal memory store (${summary.memories} memories):`);
for (const s of scopes) {
  console.log(`  ${s}`);
  for (const m of [...memory.memories.values()].filter((x) => JSON.stringify(x.scope ?? {}) === s)) console.log(`    ${m.id}  ${String(m.text).replace(/\n/g, ' / ').slice(0, 160)}`);
}
if (summary.checks.length) {
  console.log(`\nchecks ${summary.score.passed}/${summary.score.total}:`);
  for (const c of summary.checks) {
    console.log(`  ${c.pass ? 'PASS' : 'FAIL'}  ${c.turn != null ? `t${c.turn} ` : ''}${c.kind} "${c.text}"${c.source ? ` (${c.source})` : ''}`);
  }
}
console.log(`\nrun ${runId} saved to ${values.db} · ${summary.llm_calls} Claude calls · ${summary.truncations} truncations · ${((Date.now() - started) / 1000).toFixed(0)}s`);

if (values.contracts) {
  const { results, passed, total } = checkContracts(readFileSync(values.contracts, 'utf8'), readTrace(db, runId));
  console.log(`\ncontracts ${passed}/${total}:`);
  for (const r of results) console.log(`  ${r.pass ? 'PASS' : 'FAIL'}  ${r.name}: ${r.detail}`);
  if (passed < total) process.exitCode = 1;
}
