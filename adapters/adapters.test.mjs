// Tests for the live adapters and the ingest client, against a fake memsim
// server (records requests) and fake stores. Offline.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemsimClient } from './client.mjs';
import { traceMem0 } from './mem0.mjs';
import { watchMemoryDir, diffSnapshots } from './files.mjs';
import { evaluate } from '../server/memory/contracts.mjs';

async function fakeMemsim() {
  const requests = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      requests.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(body || '{}') });
      res.setHeader('Content-Type', 'application/json');
      if (req.headers.authorization !== 'Bearer msk_test_token_123456789012') { res.statusCode = 401; return res.end('{"error":"bad token"}'); }
      if (req.url === '/api/ingest/runs') { res.statusCode = 201; return res.end('{"ok":true,"runId":"11111111-1111-1111-1111-111111111111"}'); }
      res.end('{"ok":true}');
    });
  });
  await new Promise((ok) => server.listen(0, ok));
  // fetch keeps connections alive; drop them so the test process can exit
  return { url: `http://localhost:${server.address().port}`, requests, close: () => { server.closeAllConnections(); server.close(); } };
}

const events = (requests) => requests.filter((r) => r.path.endsWith('/events')).flatMap((r) => r.body.events);

test('client: start, numbered events in order, batching, finish with shadow', async () => {
  const fake = await fakeMemsim();
  const c = new MemsimClient({ url: fake.url, token: 'msk_test_token_123456789012', flushEvery: 3 });
  await c.start({ name: 'live', architecture: 'mem0' });
  c.session({ user_id: 'acme' });
  c.turn('user', 'Deadline is November 20.', { user_id: 'acme' });
  c.emit('write', { op: 'add', memory_id: 'm1', text: 'x' });
  c.emit('read', { query: 'q', hits: [] });
  await c.finish({ shadow: 'hybrid' });
  fake.close();

  const ev = events(fake.requests);
  assert.deepEqual(ev.map((e) => [e.type, e.turn, e.t]), [['session', 0, 0.1], ['turn', 1, 1.1], ['write', 1, 1.2], ['read', 1, 1.3]]);
  assert.ok(fake.requests.filter((r) => r.path.endsWith('/events')).length >= 2, 'sent in batches');
  assert.deepEqual(fake.requests.at(-1).body, { status: 'complete', meta: {}, shadow: 'hybrid' });
  assert.ok(fake.requests.every((r) => r.auth === 'Bearer msk_test_token_123456789012'));
});

test('client: a bad token fails loudly', async () => {
  const fake = await fakeMemsim();
  const c = new MemsimClient({ url: fake.url, token: 'msk_wrong_token_00000000000' });
  await assert.rejects(c.start(), /401 bad token/);
  fake.close();
  assert.throws(() => new MemsimClient({ url: fake.url, token: '' }), /API token is required/);
});

test('mem0 adapter: search -> read, add -> write, with the measured write-to-readable lag', async () => {
  const fake = await fakeMemsim();
  const c = new MemsimClient({ url: fake.url, token: 'msk_test_token_123456789012' });
  await c.start({ name: 'live', architecture: 'mem0' });
  const stored = [];
  let searchesBeforeVisible = 2; // the store makes new memories visible only after a couple of polls
  const fakeMemory = {
    async add(messages, cfg) { stored.push({ id: 'abc', memory: 'Acme migration due November 20.', user_id: cfg.userId }); return { results: [{ id: 'abc', memory: 'Acme migration due November 20.', metadata: { event: 'ADD' } }] }; },
    async search(query, cfg) {
      if (searchesBeforeVisible-- > 0) return { results: [] };
      return { results: stored.filter((m) => m.user_id === cfg.filters.user_id).map((m) => ({ id: m.id, memory: m.memory, score: 0.83 })) };
    },
  };
  const memory = traceMem0(fakeMemory, c, { measureLag: true, lagPollMs: 5 });
  memory.turn('user', 'Due Nov 20', { user_id: 'acme' });
  await memory.add([{ role: 'user', content: 'Due Nov 20' }], { userId: 'acme' });
  memory.turn('user', 'When is it due?', { user_id: 'acme' });
  const { results } = await memory.search('When is it due?', { filters: { user_id: 'acme' } });
  assert.equal(results.length, 1, 'the wrapper returns what the store returns');
  await c.finish();
  fake.close();

  const ev = events(fake.requests);
  const write = ev.find((e) => e.type === 'write');
  assert.deepEqual([write.payload.op, write.payload.memory_id, write.payload.scope], ['add', 'abc', { user_id: 'acme' }]);
  assert.ok(write.payload.readable_after_ms >= 0);
  const read = ev.find((e) => e.type === 'read');
  assert.deepEqual(read.payload.hits, [{ id: 'abc', text: 'Acme migration due November 20.', score: 0.83 }]);

  // the millisecond lag contract reads what the adapter measured
  const trace = { run: { meta: {} }, events: ev.map((e, i) => ({ ...e, seq: i })) };
  assert.equal(evaluate('write_to_readable_ms <= 5000 for 95% of writes', trace).pass, true);
  assert.equal(evaluate('write_to_readable_ms <= 0 for 100% of writes', trace).pass, write.payload.readable_after_ms === 0);
});

test('files adapter: line-level diff of a memory directory, one turn per batch of changes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'memsim-files-'));
  await mkdir(join(dir, 'memory'));
  await writeFile(join(dir, 'MEMORY.md'), '# Core\n- Acme migration due November 20\n- Sam owns it\n');
  const fake = await fakeMemsim();
  const c = new MemsimClient({ url: fake.url, token: 'msk_test_token_123456789012' });
  await c.start({ name: 'files', architecture: 'files' });
  const w = watchMemoryDir(dir, c, { scope: { user_id: 'acme' }, intervalMs: 60_000 });
  assert.equal(await w.poll(), 2, 'initial snapshot');
  await writeFile(join(dir, 'MEMORY.md'), '# Core\n- Acme migration due November 20\n- Priya owns it\n');
  await writeFile(join(dir, 'memory', '2026-11-29.md'), '- Kickoff call happened\n');
  assert.equal(await w.poll(), 3, 'one add + one delete in MEMORY.md, one add in the log');
  assert.equal(await w.poll(), 0, 'no change, nothing sent');
  w.stop();
  await c.finish();
  fake.close();
  await rm(dir, { recursive: true, force: true });

  const ev = events(fake.requests);
  assert.deepEqual(ev.filter((e) => e.turn === 2).map((e) => [e.payload.op, e.payload.target, e.payload.text]).sort(), [
    ['add', 'MEMORY.md', '- Priya owns it'],
    ['add', 'memory/2026-11-29.md', '- Kickoff call happened'],
    ['delete', 'MEMORY.md', '- Sam owns it'],
  ]);
  assert.ok(ev.filter((e) => e.turn === 1).every((e) => e.payload.reason === 'initial snapshot'));
});

test('diffSnapshots: adds and deletes per file', () => {
  const before = new Map([['a.md', ['x', 'y']]]);
  const after = new Map([['a.md', ['y', 'z']], ['b.md', ['w']]]);
  assert.deepEqual(diffSnapshots(before, after), [
    { op: 'add', file: 'a.md', text: 'z' }, { op: 'add', file: 'b.md', text: 'w' }, { op: 'delete', file: 'a.md', text: 'x' },
  ]);
});
