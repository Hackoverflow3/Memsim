// memsim ingest client: streams a live memory trace from your app to memsim.
//
//   const memsim = new MemsimClient({ url: 'http://localhost:3000', token: process.env.MEMSIM_TOKEN });
//   await memsim.start({ name: 'support bot, live', architecture: 'mem0' });
//   memsim.turn('user', 'Our deadline is November 20.', { user_id: 'acme' });
//   memsim.emit('write', { op: 'add', memory_id: 'm1', text: '...', scope: { user_id: 'acme' } });
//   await memsim.finish({ shadow: 'hybrid' });   // optionally replay the same traffic under another architecture
//
// Create the token in memsim: Settings > API tokens. Events are buffered and
// sent in batches; finish() flushes. No dependencies beyond Node 18+.

export class MemsimClient {
  constructor({ url = process.env.MEMSIM_URL ?? 'http://localhost:3000', token = process.env.MEMSIM_TOKEN, flushEvery = 25, fetchImpl = globalThis.fetch } = {}) {
    if (!token) throw new Error('memsim: an API token is required (Settings > API tokens), passed as { token } or MEMSIM_TOKEN.');
    this.url = url.replace(/\/+$/, '');
    this.token = token;
    this.flushEvery = flushEvery;
    this.fetch = fetchImpl;
    this.runId = null;
    this.turnNo = 0;
    this.steps = new Map();
    this.buffer = [];
    this.pending = Promise.resolve();
  }

  async #post(path, body) {
    const res = await this.fetch(`${this.url}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.token}` },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`memsim ${path}: ${res.status} ${data.error ?? ''}`.trim());
    return data;
  }

  /** Opens a live run. architecture: the store you are tracing (mem0, graphiti, files, ...). */
  async start({ name = 'Live session', architecture = 'live', meta = {} } = {}) {
    const { runId } = await this.#post('/api/ingest/runs', { name, architecture, meta });
    this.runId = runId;
    return runId;
  }

  /** Records one trace event at the current turn (or the one given). */
  emit(type, payload = {}, turn = this.turnNo) {
    if (!this.runId) throw new Error('memsim: call start() first.');
    const step = (this.steps.get(turn) ?? 0) + 1;
    this.steps.set(turn, step);
    this.buffer.push({ type, turn, t: Math.round((turn + Math.min(step, 9) / 10) * 10) / 10, payload });
    if (this.buffer.length >= this.flushEvery) this.flush();
  }

  /** A new message: advances the turn and records it. scope is who the conversation belongs to. */
  turn(role, text, scope) {
    this.turnNo += 1;
    this.emit('turn', { role, text, tokens: Math.ceil(String(text).length / 4), ...(scope ? { scope } : {}) });
    return this.turnNo;
  }

  session(scope, kind = 'new') {
    this.emit('session', { kind, ...(scope ? { scope } : {}) });
  }

  /** Sends buffered events (in order; overlapping calls are queued). */
  flush() {
    if (!this.buffer.length) return this.pending;
    const batch = this.buffer.splice(0, this.buffer.length);
    this.pending = this.pending.then(async () => {
      for (let i = 0; i < batch.length; i += 1000) await this.#post(`/api/ingest/runs/${this.runId}/events`, { events: batch.slice(i, i + 1000) });
    });
    return this.pending;
  }

  /** Flushes and closes the run. shadow: an architecture id to replay the same conversation under. */
  async finish({ status = 'complete', meta = {}, shadow } = {}) {
    await this.flush();
    return this.#post(`/api/ingest/runs/${this.runId}/finish`, { status, meta, ...(shadow ? { shadow } : {}) });
  }
}
