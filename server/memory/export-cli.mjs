// Export a recorded run as a trace file ({ run, events }), to commit next to
// your code and check contracts against in CI without re-running anything.
//
//   node server/memory/export-cli.mjs <run id> [--db db/memsim.db] [--out traces/name.trace.json]

import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { openTraceDb, readTrace } from './trace.mjs';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { db: { type: 'string', default: 'db/memsim.db' }, out: { type: 'string' } },
});
if (!positionals[0]) { console.error('usage: export-cli <run id> [--db path] [--out file]'); process.exit(2); }

const trace = readTrace(openTraceDb(values.db), positionals[0]);
if (!trace) { console.error(`run ${positionals[0]} not found`); process.exit(2); }
const { user_id, ...run } = trace.run; // the owner stays local
const json = JSON.stringify({ format: 'memsim-trace/1', run, events: trace.events }, null, 1);
if (values.out) { writeFileSync(values.out, json + '\n'); console.log(`wrote ${values.out} (${trace.events.length} events)`); }
else process.stdout.write(json + '\n');
