// Live adapter for Mem0: wraps a real mem0ai Memory so every add() and
// search() your agent makes lands in memsim as `write` and `read` events, the
// same trace the simulator produces.
//
//   import { Memory } from 'mem0ai/oss';
//   import { MemsimClient } from './client.mjs';
//   import { traceMem0 } from './mem0.mjs';
//
//   const memsim = new MemsimClient({ token: process.env.MEMSIM_TOKEN });
//   await memsim.start({ name: 'support bot', architecture: 'mem0' });
//   const memory = traceMem0(new Memory(config), memsim, { measureLag: true });
//
//   memory.turn('user', question, { user_id: 'acme' });       // record the conversation
//   const { results } = await memory.search(question, { filters: { user_id: 'acme' } });
//   ...
//   await memory.add(messages, { userId: 'acme' });
//   await memsim.finish();
//
// measureLag: after each add, the new memory is searched for until it comes
// back, and the real write-to-readable time is recorded (readable_after_ms),
// which the contract "write_to_readable_ms <= N for P% of writes" checks.
// What the library does inside add() (its LLM extraction) is not visible
// here, so live traces have writes and reads but no `extract` events.

const scopeOf = (cfg = {}) => {
  const f = cfg.filters ?? {};
  const s = { user_id: cfg.userId ?? f.user_id, agent_id: cfg.agentId ?? f.agent_id, run_id: cfg.runId ?? f.run_id };
  return Object.fromEntries(Object.entries(s).filter(([, v]) => v != null && v !== ''));
};

export function traceMem0(memory, client, { measureLag = false, lagTimeoutMs = 5000, lagPollMs = 200 } = {}) {
  const wrapper = Object.create(memory);

  wrapper.turn = (role, text, scope) => client.turn(role, text, scope);
  wrapper.session = (scope) => client.session(scope);

  wrapper.search = async (query, config = {}) => {
    const result = await memory.search(query, config);
    const hits = (result?.results ?? []).map((r) => ({ id: String(r.id), text: r.memory, score: r.score != null ? Math.round(r.score * 1000) / 1000 : null }));
    client.emit('read', {
      architecture: 'mem0', query, scope: scopeOf(config), requested_scope: scopeOf(config), hits,
      tokens: hits.reduce((n, h) => n + Math.ceil(String(h.text).length / 4), 0),
    });
    return result;
  };

  wrapper.add = async (messages, config = {}) => {
    const started = Date.now();
    const result = await memory.add(messages, config);
    const scope = scopeOf(config);
    for (const r of result?.results ?? []) {
      const op = String(r.metadata?.event ?? r.event ?? 'ADD').toLowerCase();
      let readable_after_ms;
      if (measureLag && op === 'add') {
        const deadline = Date.now() + lagTimeoutMs;
        while (Date.now() < deadline) {
          const found = await memory.search(r.memory, { filters: scope, topK: 10 }).catch(() => null);
          if (found?.results?.some((x) => String(x.id) === String(r.id))) { readable_after_ms = Date.now() - started; break; }
          await new Promise((ok) => setTimeout(ok, lagPollMs));
        }
      }
      client.emit('write', {
        architecture: 'mem0', op, memory_id: String(r.id), text: r.memory, scope,
        chars: String(r.memory ?? '').length, add_ms: Date.now() - started,
        ...(measureLag ? { readable_after_ms: readable_after_ms ?? null } : {}),
      });
    }
    return result;
  };

  return wrapper;
}
