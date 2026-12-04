// Manual end-to-end check of live ingest against a running memsim server
// (not part of `npm test`: it needs the server and makes Claude calls for
// the shadow run). Creates a throwaway account and deletes it afterwards.
//   node adapters/live-e2e.check.mjs [http://localhost:3000]

import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemsimClient } from './client.mjs';
import { watchMemoryDir } from './files.mjs';
import { traceMem0 } from './mem0.mjs';

const B = process.argv[2] ?? 'http://localhost:3000';
let cookie = '';
const call = async (p, body) => {
  const r = await fetch(B + p, { method: body ? 'POST' : 'GET', headers: { ...(body ? { 'Content-Type': 'application/json', Origin: B } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body && JSON.stringify(body) });
  for (const s of r.headers.getSetCookie()) { const kv = s.split(';')[0]; if (kv.startsWith('memsim_session=')) cookie = kv; }
  return [r.status, await r.json().catch(() => null)];
};
const check = (name, ok, extra = '') => console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
const password = 'live-check-pass-1';

await call('/api/signup', { email: `live-${Date.now()}@memsim.local`, name: 'Live Check', password });
try {
  let [s, d] = await call('/api/account/tokens', { name: 'e2e' });
  check('token created and shown once', s === 201 && d.token.startsWith('msk_'));
  const token = d.token, tokenId = d.id;

  // files adapter on a real directory
  const dir = await mkdtemp(join(tmpdir(), 'memsim-live-'));
  await writeFile(join(dir, 'MEMORY.md'), '# Core\n- Acme renewal is on March 3\n');
  const files = new MemsimClient({ url: B, token });
  const filesRun = await files.start({ name: 'Files live check', architecture: 'files' });
  const w = watchMemoryDir(dir, files, { scope: { user_id: 'acme' }, intervalMs: 60_000 });
  await w.poll();
  await writeFile(join(dir, 'MEMORY.md'), '# Core\n- Acme renewal is on March 10\n');
  await w.poll();
  w.stop();
  await files.finish();
  await rm(dir, { recursive: true, force: true });
  [s, d] = await call(`/api/runs/${filesRun}`);
  check('files run stored as a live run', s === 200 && d.run.producer === 'live' && d.run.status === 'complete', `${d.events.length} events`);
  check('the edit shows as delete + add at turn 2', d.events.filter((e) => e.turn === 2).map((e) => e.payload.op).sort().join(',') === 'add,delete');

  // mem0 adapter with a fake in-process store, finished with a shadow re-run under hybrid
  const store = [];
  const fakeMem0 = {
    async add(msgs, cfg) { const m = { id: `x${store.length + 1}`, memory: 'Acme renewal is on March 3 and Dana signs off.', user_id: cfg.userId }; store.push(m); return { results: [{ ...m, metadata: { event: 'ADD' } }] }; },
    async search(q, cfg) { return { results: store.filter((m) => m.user_id === cfg.filters.user_id).map((m) => ({ id: m.id, memory: m.memory, score: 0.8 })) }; },
  };
  const live = new MemsimClient({ url: B, token });
  const liveRun = await live.start({ name: 'Mem0 live check', architecture: 'mem0' });
  const mem = traceMem0(fakeMem0, live, { measureLag: true, lagPollMs: 5 });
  live.session({ user_id: 'acme' });
  mem.turn('user', 'Our renewal is on March 3 and Dana signs off.', { user_id: 'acme' });
  await mem.search('Our renewal is on March 3 and Dana signs off.', { filters: { user_id: 'acme' } });
  mem.turn('assistant', 'Noted: renewal March 3, Dana signs off.', { user_id: 'acme' });
  await mem.add([{ role: 'user', content: 'renewal March 3' }], { userId: 'acme' });
  live.session({ user_id: 'acme' });
  mem.turn('user', 'Who signs off on the renewal?', { user_id: 'acme' });
  await mem.search('Who signs off on the renewal?', { filters: { user_id: 'acme' } });
  mem.turn('assistant', 'Dana.', { user_id: 'acme' });
  const fin = await live.finish({ shadow: 'hybrid' });
  check('live run finished with a shadow run', fin.status === 'complete' && fin.shadowRunId, fin.shadow_error ?? '');

  [s, d] = await call(`/api/runs/${liveRun}/contracts`, { yaml: 'contracts:\n  - name: lag\n    assert: write_to_readable_ms <= 5000 for 95% of writes\n  - name: leaks\n    assert: no leaks' });
  check('ms lag contract on the live trace', s === 200 && d.ok, d.results?.map((r) => r.detail).join(' | '));

  let shadow;
  for (let i = 0; i < 60; i++) { [, shadow] = await call(`/api/runs/${fin.shadowRunId}`); if (shadow.run.status !== 'running') break; await new Promise((r) => setTimeout(r, 2000)); }
  check('shadow run replayed the live conversation under hybrid', shadow.run.status === 'complete' && shadow.run.architecture === 'hybrid' && shadow.events.filter((e) => e.type === 'turn').length === 4);
  [s, d] = await call(`/api/diff?a=${liveRun}&b=${fin.shadowRunId}`);
  check('live vs shadow diff', s === 200 && d.verdicts.length > 0, d.verdicts[0]);

  [s, d] = await call('/api/account/tokens/revoke', { id: tokenId });
  const revoked = new MemsimClient({ url: B, token });
  let refused = false;
  try { await revoked.start({ name: 'after revoke' }); } catch (err) { refused = /401/.test(err.message); }
  check('a revoked token is refused', refused);
  [s, d] = await call('/api/account/activity');
  check('token and ingest actions audited', ['token.create', 'ingest.start', 'ingest.finish', 'token.revoke'].every((a) => d.events.some((e) => e.action === a)));
} finally {
  await call('/api/account/delete', { password });
  console.log('throwaway account deleted');
}
