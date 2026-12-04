// Live adapter for plain-file memory (MEMORY.md and dated logs: the Letta /
// OpenClaw / MemGPT file pattern). Watches a directory, diffs the Markdown
// files on every poll, and streams each added or removed line to memsim as a
// `write` event (target = the file). Every poll that finds changes is a turn.
//
//   MEMSIM_TOKEN=msk_... node adapters/files.mjs ./memory --user acme [--interval 2000] [--name "my agent"]
//
// A file watcher sees what the agent wrote, not what it read or why, so these
// traces have writes only: no reads, extractions or truncations.

import { readdir, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { MemsimClient } from './client.mjs';

const lineId = (file, text) => `${file}#${createHash('sha1').update(text).digest('hex').slice(0, 8)}`;

async function readTree(dir, root = dir, out = new Map()) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) { if (!entry.name.startsWith('.')) await readTree(full, root, out); continue; }
    if (!/\.(md|markdown|txt)$/i.test(entry.name)) continue;
    // every non-empty line is a memory; Markdown headings are structure, not facts
    const lines = (await readFile(full, 'utf8')).split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^#{1,6}(\s|$)/.test(l));
    out.set(relative(root, full).split(sep).join('/'), lines);
  }
  return out;
}

/** Diffs two snapshots ({ file -> lines }) into add / delete operations. */
export function diffSnapshots(before, after) {
  const ops = [];
  for (const [file, lines] of after) {
    const old = new Set(before.get(file) ?? []);
    for (const text of lines) if (!old.has(text)) ops.push({ op: 'add', file, text });
  }
  for (const [file, lines] of before) {
    const now = new Set(after.get(file) ?? []);
    for (const text of lines) if (!now.has(text)) ops.push({ op: 'delete', file, text });
  }
  return ops;
}

/** Polls `dir` and streams changes until stop() is called. Returns { stop, poll }. */
export function watchMemoryDir(dir, client, { scope, intervalMs = 2000 } = {}) {
  let snapshot = new Map();
  let first = true;
  const poll = async () => {
    const next = await readTree(dir);
    const ops = diffSnapshots(snapshot, next);
    snapshot = next;
    if (!ops.length) return 0;
    client.turnNo += 1; // one turn per batch of changes
    for (const o of ops) {
      client.emit('write', {
        architecture: 'files', op: o.op, memory_id: lineId(o.file, o.text), text: o.text, target: o.file,
        scope, chars: o.text.length, ...(first ? { reason: 'initial snapshot' } : {}),
      });
    }
    first = false;
    await client.flush();
    return ops.length;
  };
  const timer = setInterval(() => poll().catch((err) => console.error('[memsim files]', err.message)), intervalMs);
  return { poll, stop: () => clearInterval(timer) };
}

/* CLI */
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split(/[\\/]/).pop())) {
  const { parseArgs } = await import('node:util');
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { user: { type: 'string' }, interval: { type: 'string', default: '2000' }, name: { type: 'string' } } });
  if (!positionals[0] || !values.user) { console.error('usage: MEMSIM_TOKEN=... node adapters/files.mjs <memory dir> --user <user id> [--interval ms] [--name label]'); process.exit(2); }
  const client = new MemsimClient();
  const runId = await client.start({ name: values.name ?? `Files: ${positionals[0]}`, architecture: 'files' });
  console.log(`memsim live run ${runId}: watching ${positionals[0]} (Ctrl+C to finish)`);
  const watcher = watchMemoryDir(positionals[0], client, { scope: { user_id: values.user }, intervalMs: Number(values.interval) });
  await watcher.poll();
  process.on('SIGINT', async () => { watcher.stop(); await client.finish(); console.log('\nfinished'); process.exit(0); });
}
