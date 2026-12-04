// Check memory contracts against recorded traces. Exits 1 if any contract
// fails, so it works as a CI step (a failing contract is a red check).
//
//   node server/memory/contracts-cli.mjs memsim.contracts.yaml traces/*.trace.json
//   node server/memory/contracts-cli.mjs memsim.contracts.yaml --run <run id> [--db db/memsim.db]

import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { checkContracts, parseContracts } from './contracts.mjs';
import { openTraceDb, readTrace } from './trace.mjs';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { run: { type: 'string', multiple: true }, db: { type: 'string', default: 'db/memsim.db' } },
});
const [contractsFile, ...traceFiles] = positionals;
if (!contractsFile || (!traceFiles.length && !values.run?.length)) {
  console.error('usage: contracts-cli <contracts.yaml> <trace.json>...   or   contracts-cli <contracts.yaml> --run <id> [--db path]');
  process.exit(2);
}

const contracts = parseContracts(readFileSync(contractsFile, 'utf8'));
const traces = traceFiles.map((f) => ({ label: f, trace: JSON.parse(readFileSync(f, 'utf8')) }));
if (values.run?.length) {
  const db = openTraceDb(values.db);
  for (const id of values.run) {
    const trace = readTrace(db, id);
    if (!trace) { console.error(`run ${id} not found in ${values.db}`); process.exit(2); }
    traces.push({ label: `run ${id}`, trace });
  }
}

let failed = 0;
for (const { label, trace } of traces) {
  const { results, passed, total } = checkContracts(contracts, trace);
  console.log(`\n${trace.run.name} (${trace.run.architecture ?? '?'}) · ${label} · ${passed}/${total}`);
  for (const r of results) {
    console.log(`  ${r.pass ? 'PASS' : 'FAIL'}  ${r.name}: ${r.detail}${!r.pass && r.turns.length ? `  [turn ${r.turns.join(', ')}]` : ''}`);
    if (!r.pass) failed += 1;
  }
}
console.log(failed ? `\n${failed} contract check(s) failed` : '\nall contracts hold');
process.exit(failed ? 1 : 0);
