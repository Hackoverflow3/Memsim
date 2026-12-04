// memsim Simulator: start runs (scenario, imported transcript, uploaded trace),
// follow them live, and analyse them: replay, summary, fact lifecycle, leakage
// map, budget over time, contracts, explain, and the diff of two runs.
// Text from runs and models is always written with textContent.

(() => {
  const { api, el, toast, timeAgo } = window.memsim;
  const $ = (id) => document.getElementById(id);
  /** Replaces a node's children, skipping empty ones (null from optional sections). */
  const put = (id, ...kids) => $(id).replaceChildren(...kids.filter((k) => k != null && k !== false));
  const SVG = 'http://www.w3.org/2000/svg';
  const svg = (tag, attrs = {}, ...kids) => {
    const n = document.createElementNS(SVG, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    n.append(...kids.filter(Boolean));
    return n;
  };

  let architectures = [];
  let scenarios = [];
  let runs = [];
  let source = 'scenario';
  let current = null;      // { run, events }
  let analysis = null;     // cached /analysis for the current run
  let turn = 0;
  let maxTurn = 0;
  let playing = null;
  let poll = null;
  let tab = 'replay';

  const archName = (id) => architectures.find((a) => a.id === id)?.name ?? id ?? 'unknown';
  const runLabel = (r) => (r.engine === 'real' ? 'mem0ai library' : `${archName(r.architecture)}${r.algorithm && r.algorithm !== 'real' ? ` ${r.algorithm}` : ''}`) + (r.switched ? ` → ${archName(r.switched.to)} at t${r.switched.at}` : '');

  /* ================================================================ new run */

  async function loadCatalog() {
    [{ architectures }, { scenarios }] = await Promise.all([api('/api/architectures'), api('/api/scenarios')]);
    const opts = () => architectures.map((a) => el('option', { value: a.id, text: `${a.name} (${a.kind})` }));
    put('fArch', ...opts());
    put('rerunArch', ...opts());
    put('fSwitchTo', el('option', { value: '', text: 'No switch' }), ...opts());
    put('fScenario', ...scenarios.map((s) => el('option', { value: s.id, text: `${s.name} (${s.turns} turns, ${s.checks} checks)` })));
    const q = new URLSearchParams(location.search);
    if (q.get('scenario') && scenarios.some((s) => s.id === q.get('scenario'))) $('fScenario').value = q.get('scenario');
    if (q.get('architecture') && architectures.some((a) => a.id === q.get('architecture'))) $('fArch').value = q.get('architecture');
    syncForm();
  }

  function syncForm() {
    const arch = architectures.find((a) => a.id === $('fArch').value);
    const isMem0 = arch?.id === 'mem0';
    $('engineRow').hidden = !isMem0;
    $('algoRow').hidden = !isMem0 || $('fEngine').value === 'real';
    $('archDesc').textContent = arch ? `${arch.summary} Scoped by: ${arch.scopes}.` : '';
    const s = scenarios.find((x) => x.id === $('fScenario').value);
    $('scenarioDesc').textContent = s ? s.description + (s.budget?.cap ? ` Default context budget: ${s.budget.cap} tokens.` : '') : '';
    const isTrace = source === 'trace';
    for (const id of ['fArch', 'fEngine', 'fAlgo', 'fCap', 'fSwitchTo', 'fSwitchAt']) $(id).disabled = isTrace;
    $('runBtn').textContent = isTrace ? 'Upload trace' : 'Run simulation';
    $('runNote').textContent = isTrace ? 'Stored as-is; nothing is re-run.' : 'Live Claude calls on your subscription, about one per exchange.';
  }
  ['fArch', 'fEngine', 'fScenario'].forEach((id) => $(id).addEventListener('change', syncForm));

  document.querySelectorAll('.sim-srctab').forEach((b) => b.addEventListener('click', () => {
    source = b.dataset.src;
    document.querySelectorAll('.sim-srctab').forEach((x) => x.setAttribute('aria-selected', String(x === b)));
    document.querySelectorAll('[data-srcpanel]').forEach((p) => { p.hidden = p.dataset.srcpanel !== source; });
    syncForm();
  }));

  const runOptions = () => ({
    architecture: $('fArch').value, engine: $('fArch').value === 'mem0' ? $('fEngine').value : 'simulated',
    algorithm: $('fAlgo').value, cap: $('fCap').value,
    ...($('fSwitchTo').value ? { switchTo: $('fSwitchTo').value, switchAt: $('fSwitchAt').value || 2 } : {}),
  });

  $('runForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('runBtn').disabled = true;
    try {
      let runId;
      if (source === 'scenario') {
        ({ runId } = await api('/api/runs', { scenario: $('fScenario').value, ...runOptions() }));
      } else if (source === 'transcript') {
        ({ runId } = await api('/api/runs/import', { transcript: $('tText').value, name: $('tName').value, user_id: $('tUser').value, ...runOptions() }));
      } else {
        const file = $('traceFile').files[0];
        if (!file) throw new Error('Choose a trace file first.');
        if (file.size > 8 * 1024 * 1024) throw new Error('Trace files can be 8 MB at most.');
        let trace;
        try { trace = JSON.parse(await file.text()); } catch { throw new Error("That file isn't valid JSON."); }
        ({ runId } = await api('/api/runs/upload', { trace }));
      }
      toast(source === 'trace' ? 'Trace uploaded.' : 'Simulation started. You can watch it live.');
      await loadRuns();
      openRun(runId, { follow: true });
    } catch (err) { toast(err.message, true); }
    $('runBtn').disabled = false;
  });

  /* ================================================================ runs list */

  function statusBadge(r) {
    if (r.status === 'running') return el('span', { class: 'badge sim-running', text: 'Running' });
    if (r.status === 'error') return el('span', { class: 'badge sim-failed', title: r.error ?? '', text: 'Failed' });
    return el('span', { class: 'badge badge--ok', text: r.producer === 'import' ? 'Imported' : 'Complete' });
  }

  async function loadRuns() {
    ({ runs } = await api('/api/runs'));
    $('runsCount').textContent = runs.length ? `${runs.length} run${runs.length === 1 ? '' : 's'}` : '';
    put('runRows', ...(runs.length ? runs.map((r) => el('tr', { class: current?.run.id === r.id ? 'sim-row-on' : '' },
      el('td', {}, el('button', { type: 'button', class: 'linkbtn', style: 'font-size:14px;text-align:left;', text: r.name, onclick: () => openRun(r.id) })),
      el('td', { class: 'dim', text: runLabel(r) }),
      el('td', {}, statusBadge(r)),
      el('td', { class: r.score?.total ? (r.score.passed === r.score.total ? 'ok' : 'bad') : 'dim', text: r.score?.total ? `${r.score.passed} / ${r.score.total}` : '-' }),
      el('td', { text: r.memories ?? '-' }),
      el('td', { class: 'dim', title: r.created_at, text: timeAgo(r.created_at) }),
      el('td', { style: 'text-align:right;' }, r.status === 'running' ? null
        : el('button', { type: 'button', class: 'btn btn-sm', text: 'Delete', 'aria-label': `Delete run ${r.name}`, onclick: () => removeRun(r) })),
    )) : [el('tr', {}, el('td', { colspan: '7', class: 'dim', text: 'No runs yet. Pick a scenario above and run it.' }))]));
    fillDiffSelects();
    return runs;
  }

  async function removeRun(r) {
    if (!confirm(`Delete this run of "${r.name}"?`)) return;
    try {
      await api(`/api/runs/${r.id}/delete`, {});
      if (current?.run.id === r.id) { current = null; $('viewer').hidden = true; }
      toast('Run deleted.');
      loadRuns();
    } catch (err) { toast(err.message, true); }
  }

  /* ================================================================ viewer */

  async function openRun(id, { follow = false } = {}) {
    clearInterval(poll); stopPlay();
    const data = await api(`/api/runs/${id}`);
    const firstOpen = current?.run.id !== id;
    current = data;
    analysis = null;
    maxTurn = data.events.reduce((m, e) => Math.max(m, e.turn ?? 0), 0);
    if (firstOpen || follow || data.run.status === 'running') turn = maxTurn;
    $('viewer').hidden = false;
    $('exportBtn').href = `/api/runs/${id}/export`;
    $('rerunArch').value = data.run.architecture && architectures.some((a) => a.id === data.run.architecture) ? data.run.architecture : 'hybrid';
    history.replaceState(null, '', `simulator.html?run=${id}`);
    if (firstOpen) { put('lifeBox', ); put('contractsBox', ); put('explainBox', ); }
    renderHeader();
    renderTab();
    if (firstOpen) $('viewer').scrollIntoView({ behavior: 'smooth', block: 'start' });
    if (data.run.status === 'running') {
      poll = setInterval(async () => {
        const fresh = await api(`/api/runs/${id}`).catch(() => null);
        if (!fresh || current?.run.id !== id) return clearInterval(poll);
        const atEnd = turn === maxTurn;
        current = fresh; analysis = null;
        maxTurn = fresh.events.reduce((m, e) => Math.max(m, e.turn ?? 0), 0);
        if (atEnd) turn = maxTurn;
        renderHeader(); renderTab();
        if (fresh.run.status !== 'running') { clearInterval(poll); loadRuns(); toast(fresh.run.status === 'complete' ? 'Simulation finished.' : 'Simulation failed.', fresh.run.status !== 'complete'); }
      }, 2000);
    }
    loadRuns();
  }

  function renderHeader() {
    const { run } = current;
    const meta = run.meta ?? {};
    $('h-viewer').textContent = run.name;
    put('viewerMeta', statusBadge(run), el('span', { text: ` ${runLabel({ ...run, switched: meta.switched })} · started ${timeAgo(run.created_at)}${meta.budget?.cap ? ` · budget ${meta.budget.cap} tokens` : ''}` }));
    if (run.status === 'error') $('viewerMeta').append(el('div', { class: 'bad', style: 'margin-top:6px;font-size:13px;flex-basis:100%;', text: meta.error ?? 'The run failed.' }));
    const out = [];
    const chip = (label, value, cls = '') => out.push(el('span', { class: `sim-chip ${cls}` }, el('b', { text: String(value) }), label));
    if (meta.score?.total) chip(' checks passed', `${meta.score.passed}/${meta.score.total}`, meta.score.passed === meta.score.total ? 'is-ok' : 'is-bad');
    if (meta.memories != null) chip(' memories', meta.memories);
    if (meta.llm_calls != null) chip(' Claude calls', meta.llm_calls);
    if (meta.truncations) chip(' truncations', meta.truncations, 'is-warn');
    put('viewerChips', ...out);
  }

  document.querySelectorAll('#viewTabs [data-tab]').forEach((b) => b.addEventListener('click', () => {
    tab = b.dataset.tab;
    document.querySelectorAll('#viewTabs [data-tab]').forEach((x) => { x.setAttribute('aria-selected', String(x === b)); x.classList.toggle('on', x === b); });
    stopPlay();
    renderTab();
  }));
  document.querySelector('#viewTabs [data-tab="replay"]').classList.add('on');

  async function getAnalysis() {
    analysis ??= await api(`/api/runs/${current.run.id}/analysis`);
    return analysis;
  }

  function renderTab() {
    document.querySelectorAll('[data-view]').forEach((v) => { v.hidden = v.dataset.view !== tab; });
    if (!current) return;
    if (tab === 'replay') renderReplay();
    else if (tab === 'summary') getAnalysis().then(renderSummary).catch((e) => toast(e.message, true));
    else if (tab === 'leakage') getAnalysis().then(renderLeakage).catch((e) => toast(e.message, true));
    else if (tab === 'budget') getAnalysis().then(renderBudget).catch((e) => toast(e.message, true));
    else if (tab === 'lifecycle') renderLifeSuggestions();
    else if (tab === 'contracts') loadContractsExample();
    else if (tab === 'explain') renderExplainSuggestions();
  }

  const jump = (t) => {
    turn = t;
    tab = 'replay';
    document.querySelectorAll('#viewTabs [data-tab]').forEach((x) => { const on = x.dataset.tab === 'replay'; x.setAttribute('aria-selected', String(on)); x.classList.toggle('on', on); });
    renderTab();
    $('viewer').scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  const turnLinks = (turns) => [...new Set(turns)].filter((t) => t != null).slice(0, 8).map((t) => el('button', { type: 'button', class: 'sim-turnlink mono', text: `t${t}`, onclick: () => jump(t) }));

  /* ---------------------------------------------------------------- replay */

  function renderReplay() {
    const { run, events } = current;
    $('scrub').max = String(maxTurn);
    $('scrub').value = String(turn);
    $('turnLabel').textContent = `turn ${turn} / ${maxTurn}${run.status === 'running' ? ' · live' : ''}`;
    const upTo = events.filter((e) => (e.turn ?? 0) <= turn);
    const now = events.filter((e) => (e.turn ?? 0) === turn);
    renderConversation(upTo);
    renderStore(upTo, now);
    renderLog(now);
    renderContext(upTo);
    renderChecks(run.meta?.checks ?? []);
  }

  function renderConversation(upTo) {
    const items = [];
    for (const e of upTo) {
      const p = e.payload;
      if (e.type === 'turn') items.push(el('div', { class: `sim-msg sim-msg--${p.role}${e.turn === turn ? ' is-now' : ''}` }, el('span', { class: 'mono sim-msg__t', text: `t${e.turn}` }), el('span', { text: p.text })));
      else if (e.type === 'session' && p.kind === 'switch') items.push(el('div', { class: 'sim-divider sim-divider--switch mono', text: `switched ${archName(p.from)} → ${archName(p.to)} · ${p.items} item(s) handed over` }));
      else if (e.type === 'session') items.push(el('div', { class: 'sim-divider mono', text: `new session · ${Object.values(p.scope ?? {}).join(' / ')}` }));
      else if (e.type === 'spawn') items.push(el('div', { class: 'sim-marker mono', text: `→ spawn ${p.child}${p.prompt ? `: ${p.prompt}` : ''}` }));
      else if (e.type === 'return') items.push(el('div', { class: 'sim-marker sim-marker--ret mono', text: `← ${p.child} returned: ${p.facts_learned.join('; ') || 'nothing'}` }));
    }
    put('paneConv', ...(items.length ? items : [el('div', { class: 'dim', text: 'Waiting for the first turn…' })]));
    $('paneConv').scrollTop = $('paneConv').scrollHeight;
  }

  /** Replays write events to rebuild the store as it stood at the current turn. */
  function renderStore(upTo, now) {
    const store = new Map();
    for (const e of upTo.filter((x) => x.type === 'write' && x.payload.memory_id && x.payload.op !== 'distill')) {
      const p = e.payload;
      const prev = store.get(p.memory_id);
      if (p.op === 'add') store.set(p.memory_id, { id: p.memory_id, text: p.text, scope: p.scope, target: p.target, edge: p.edge, born: e.turn, changed: e.turn, op: 'add', reason: p.reason });
      else if (p.op === 'update' && prev) Object.assign(prev, { text: p.text, changed: e.turn, op: 'update', old: p.old_text, evolved: p.evolved });
      else if (p.op === 'delete' || p.op === 'expire') store.set(p.memory_id, { ...(prev ?? { id: p.memory_id, scope: p.scope }), text: p.text, changed: e.turn, op: p.op });
    }
    const read = [...now].reverse().find((e) => e.type === 'read');
    const recalled = new Map((read?.payload.hits ?? []).map((h) => [h.id, h.score]));
    const distill = now.find((e) => e.type === 'write' && e.payload.op === 'distill');

    const visible = [...store.values()].filter((m) => !['delete', 'expire'].includes(m.op) || m.changed === turn);
    $('storeCount').textContent = `· ${visible.filter((m) => !['delete', 'expire'].includes(m.op)).length}`;
    const groups = new Map();
    for (const m of visible) {
      const key = Object.entries(m.scope ?? {}).map(([k, v]) => `${k}=${v}`).join(' ') || '(unscoped)';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(m);
    }
    const out = distill ? [el('div', { class: 'sim-ctx__cut', style: 'margin-bottom:4px;', text: distill.payload.text })] : [];
    for (const [scope, list] of groups) {
      out.push(el('div', { class: 'mono sim-scope', text: scope }));
      for (const m of list) {
        const tags = [];
        if (m.target) tags.push(el('span', { class: 'sim-tag sim-tag--target', text: m.target }));
        if (m.changed === turn && m.op === 'add') tags.push(el('span', { class: 'sim-tag sim-tag--new', text: m.reason === 'handover' ? 'handed over' : 'new' }));
        if (m.changed === turn && m.op === 'update') tags.push(el('span', { class: 'sim-tag sim-tag--upd', text: m.evolved ? 'evolved' : 'updated' }));
        if (m.changed === turn && m.op === 'delete') tags.push(el('span', { class: 'sim-tag sim-tag--del', text: 'deleted' }));
        if (m.changed === turn && m.op === 'expire') tags.push(el('span', { class: 'sim-tag sim-tag--del', text: 'expired' }));
        if (recalled.has(m.id)) tags.push(el('span', { class: 'sim-tag sim-tag--read', text: `recalled ${recalled.get(m.id)}` }));
        out.push(el('div', { class: 'sim-mem' + (recalled.has(m.id) ? ' is-read' : '') + (['delete', 'expire'].includes(m.op) ? ' is-del' : ''), title: m.old ? `was: ${m.old}` : '' },
          el('div', { class: 'sim-mem__head' }, el('span', { class: 'mono', text: m.id }), ...tags),
          m.edge ? el('div', { class: 'mono sim-edge', text: m.edge }) : null,
          el('div', { text: m.text })));
      }
    }
    put('paneStore', ...(out.length ? out : [el('div', { class: 'dim', text: 'Empty: nothing written yet.' })]));
  }

  function describe(e) {
    const p = e.payload;
    switch (e.type) {
      case 'turn': return ['turn', `${p.role}, ${p.tokens} tokens`];
      case 'read': return ['read', `"${p.query.slice(0, 50)}${p.query.length > 50 ? '…' : ''}" → ${p.hits.length} hit(s), ${p.tokens} tokens${p.pending_edges ? `, ${p.pending_edges} edge(s) still ingesting` : ''}`];
      case 'extract': return ['extract', `${p.facts.length} item(s) extracted${p.duplicates ? `, ${p.duplicates} duplicate(s) dropped` : ''}`];
      case 'write': return ['write', p.op === 'distill' ? p.text : `${p.op.toUpperCase()} ${p.memory_id}${p.target ? ` → ${p.target}` : ''}${p.readable_from != null ? ` (readable from t${p.readable_from})` : ''}`];
      case 'truncate': return ['truncate', `${p.tier === 'MEMORY.md' ? 'MEMORY.md' : 'context'} over cap by ${p.over_by} ${p.unit ?? 'tokens'}: dropped ${p.dropped.map((d) => (d.kind === 'turn' ? `turn ${d.turn}` : d.id)).join(', ')}`];
      case 'session': return ['session', p.kind === 'switch' ? `switched ${archName(p.from)} → ${archName(p.to)}` : `new session ${Object.values(p.scope ?? {}).join(' / ')}`];
      case 'spawn': return ['spawn', `→ ${p.child}`];
      case 'return': return ['return', `← ${p.child}, ${p.facts_learned.length} fact(s)`];
      default: return [e.type, ''];
    }
  }

  function renderLog(now) {
    put('paneLog', ...(now.length ? now.map((e) => {
      const [kind, text] = describe(e);
      return el('div', {}, el('span', { class: 'sim-log__t', text: `t${e.t ?? e.turn} ` }), el('span', { class: `sim-log__k sim-log__k--${kind}`, text: kind }), ` ${text}`);
    }) : [el('div', { class: 'dim', text: 'No events at this turn.' })]));
  }

  function renderContext(upTo) {
    const read = [...upTo].reverse().find((e) => e.type === 'read' && e.payload.context);
    if (!read) { put('paneCtx', el('div', { class: 'dim', text: 'The context is built on the next user turn.' })); return; }
    const c = read.payload.context;
    const cut = upTo.find((e) => e.type === 'truncate' && e.turn === read.turn && e.payload.unit !== 'chars');
    const coreCut = upTo.find((e) => e.type === 'truncate' && e.turn === read.turn && e.payload.unit === 'chars');
    const scale = Math.max(c.total, c.cap ?? 0, 1);
    const seg = (cls, tokens, label) => (tokens > 0 ? el('div', { class: `sim-ctx__seg ${cls}`, style: `flex-grow:${tokens};`, title: `${label}: ${tokens} tokens` }) : null);
    const droppedOf = (kind) => (cut ? cut.payload.dropped.filter((d) => d.kind === kind).reduce((n, d) => n + d.tokens, 0) : 0);
    const bar = el('div', { class: 'sim-ctx__bar' },
      seg('is-sys', c.system, 'system prompt'),
      seg('is-mem', c.memory - droppedOf('memory'), 'recalled memories'),
      seg('is-conv', c.conversation - droppedOf('turn'), 'conversation'),
      seg('is-over', droppedOf('turn') + droppedOf('memory'), 'cut over the cap'),
      el('div', { class: 'sim-ctx__fill', style: `flex-grow:${Math.max(scale - c.total, 0)};` }));
    if (c.cap) bar.append(el('div', { class: 'sim-ctx__cap', style: `bottom:${(c.cap / scale) * 100}%;`, title: `cap ${c.cap}` }));
    const row = (cls, label, value) => el('div', { class: 'sim-ctx__row' }, el('span', {}, el('i', { class: `sim-ctx__sw ${cls}` }), label), el('b', { class: 'mono', text: value }));
    put('paneCtx', el('div', { class: 'sim-ctx' }, bar, el('div', { class: 'sim-ctx__rows' },
      el('div', { class: 'mono dim', style: 'font-size:12px;', text: `as of t${read.turn}` }),
      row('is-sys', 'system prompt', c.system),
      row('is-mem', 'recalled memories', c.memory),
      row('is-conv', 'conversation', c.conversation),
      el('div', { class: 'sim-ctx__total' }, el('b', { class: 'h', text: c.total.toLocaleString() }), el('span', { text: c.cap ? ` / ${c.cap.toLocaleString()} cap` : ' tokens, no cap' })),
      cut ? el('div', { class: 'sim-ctx__cut' }, el('b', { text: `Truncated ${cut.payload.over_by} tokens over the cap` }), el('div', { text: `Dropped ${cut.payload.dropped.map((d) => (d.kind === 'turn' ? `turn ${d.turn}` : `memory ${d.id}`)).join(', ')}.` })) : null,
      coreCut ? el('div', { class: 'sim-ctx__cut' }, el('b', { text: `MEMORY.md over its ${coreCut.payload.cap}-character cap` }), el('div', { text: `${coreCut.payload.dropped.length} line(s) not loaded: ${coreCut.payload.dropped.map((d) => d.id).join(', ')}.` })) : null,
    )));
  }

  function renderChecks(checks) {
    $('checksBox').hidden = !checks.length;
    put('checksList', ...checks.map((c) => el('button', { type: 'button', class: `sim-check ${c.pass ? 'is-pass' : 'is-fail'}`, onclick: () => { if (c.turn != null) { turn = c.turn; stopPlay(); renderReplay(); } } },
      el('span', { class: 'sim-check__icon', text: c.pass ? '✓' : '✗' }),
      el('span', { class: 'mono', text: c.turn != null ? `t${c.turn}` : 'end' }),
      el('span', { text: `${c.kind === 'expect' ? 'should see' : c.kind === 'forbid' ? 'must not see' : ''} "${c.text}"` }),
      el('span', { class: 'dim', text: c.source ? `· ${c.kind === 'forbid' && !c.pass ? 'leaked via ' : c.kind === 'expect' && c.pass ? 'found in ' : ''}${c.source}` : '' }),
    )));
  }

  /* transport */
  const go = (t) => { turn = Math.max(0, Math.min(maxTurn, t)); renderReplay(); };
  function stopPlay() { clearInterval(playing); playing = null; $('playBtn').textContent = '▶'; $('playBtn').setAttribute('aria-label', 'Play'); }
  $('prevBtn').addEventListener('click', () => { stopPlay(); go(turn - 1); });
  $('nextBtn').addEventListener('click', () => { stopPlay(); go(turn + 1); });
  $('scrub').addEventListener('input', () => { stopPlay(); go(Number($('scrub').value)); });
  $('playBtn').addEventListener('click', () => {
    if (playing) return stopPlay();
    if (turn >= maxTurn) go(0);
    $('playBtn').textContent = '❚❚'; $('playBtn').setAttribute('aria-label', 'Pause');
    playing = setInterval(() => { if (turn >= maxTurn) stopPlay(); else go(turn + 1); }, 1200);
  });

  /* ---------------------------------------------------------------- summary */

  function renderSummary({ summary: s, leakage }) {
    const tile = (label, value, sub, turns, cls = '') => el('div', { class: `card sim-tile ${cls}` },
      el('div', { class: 'h', text: String(value) }), el('b', { text: label }), sub ? el('span', { text: sub }) : null,
      turns?.length ? el('div', { class: 'sim-turnlinks' }, ...turnLinks(turns)) : null);
    const r = s.recalled_when_needed;
    put('summaryBox', 
      el('div', { class: 'sim-tiles' },
        tile('facts introduced', s.facts_introduced.value, 'extracted from the conversation', s.facts_introduced.turns),
        tile('memories written', s.facts_stored.value, s.facts_changed.value ? `${s.facts_changed.value} updated, deleted or expired` : 'none changed later', s.facts_stored.turns),
        tile('recalled when needed', r.of ? `${r.value}/${r.of}` : '-', 'expected facts in context', r.turns, r.of && r.value === r.of ? 'is-ok' : ''),
        tile('dropped', s.dropped.value, 'expected but missing', s.dropped.turns, s.dropped.value ? 'is-bad' : ''),
        tile('leakage events', s.leakage_events.value, s.leakage_events.crossovers ? `${s.leakage_events.crossovers} cross-agent reads too` : 'reads across users or chats', s.leakage_events.turns, s.leakage_events.value ? 'is-bad' : ''),
        tile('forbidden facts seen', s.forbidden_seen.value, 'must-not-see checks failed', s.forbidden_seen.turns, s.forbidden_seen.value ? 'is-bad' : ''),
        tile('peak context', s.peak_context.value.toLocaleString(), s.peak_context.cap ? `tokens, cap ${s.peak_context.cap}` : 'tokens', s.peak_context.turns),
        tile('truncations', s.truncations.value, 'context or MEMORY.md over cap', s.truncations.turns, s.truncations.value ? 'is-warn' : ''),
        tile('memory share', `${s.memory_share}%`, `of context, ${s.avg_memory_tokens} tokens a turn on average`),
        tile('Claude calls', s.llm_calls ?? '-', `${s.reads} recalls · ${s.store_size ?? '-'} memories at the end`),
      ),
      s.memory_tokens_per_turn.length ? el('div', { class: 'sim-sparkwrap' }, el('div', { class: 'eb', style: 'font-size:11px;', text: 'Tokens spent on memory per turn' }), spark(s.memory_tokens_per_turn)) : null,
    );
  }

  function spark(points) {
    const w = 600, h = 80, max = Math.max(...points.map((p) => p.tokens), 1);
    const bw = w / points.length;
    return svg('svg', { viewBox: `0 0 ${w} ${h + 18}`, class: 'sim-spark', role: 'img', 'aria-label': 'Memory tokens per user turn' },
      ...points.map((p, i) => svg('g', {},
        svg('rect', { x: i * bw + 2, y: h - (p.tokens / max) * h, width: Math.max(bw - 4, 2), height: Math.max((p.tokens / max) * h, 1), rx: 2, class: 'sim-spark__bar' }, svg('title', {}, document.createTextNode(`t${p.turn}: ${p.tokens} tokens`))),
        svg('text', { x: i * bw + bw / 2, y: h + 14, 'text-anchor': 'middle', class: 'sim-spark__label' }, document.createTextNode(`t${p.turn}`)))));
  }

  /* ---------------------------------------------------------------- lifecycle */

  function renderLifeSuggestions() {
    const facts = new Set();
    for (const c of current.run.meta?.checks ?? []) if (c.kind === 'expect') facts.add(c.text);
    for (const e of current.events) if (e.type === 'extract') for (const f of e.payload.facts.slice(0, 2)) if (facts.size < 8) facts.add(f.slice(0, 60));
    put('lifeSuggest', ...[...facts].slice(0, 8).map((f) => el('button', { type: 'button', class: 'tag', text: f, onclick: () => { $('lifeFact').value = f; traceFact(); } })));
  }

  async function traceFact() {
    const fact = $('lifeFact').value.trim();
    if (!fact) return;
    try {
      const lc = await api(`/api/runs/${current.run.id}/lifecycle?fact=${encodeURIComponent(fact)}`);
      const outcome = { lost: ['bad', 'Lost'], recalled: ['ok', 'Recalled when needed'], stored: ['', 'Stored'], truncated: ['bad', 'Truncated'], deleted: ['bad', 'Deleted'], expire: ['', 'Expired'], 'never seen': ['dim', 'Never seen in this run'] }[lc.outcome] ?? ['', lc.outcome];
      put('lifeBox', 
        el('div', { class: 'sim-life__head' }, el('b', { text: `"${lc.phrase}"` }), el('span', { class: outcome[0], text: outcome[1] })),
        lc.steps.length ? el('ol', { class: 'sim-life' }, ...lc.steps.map((s) => el('li', { class: `sim-life__step is-${s.kind}` },
          el('button', { type: 'button', class: 'sim-turnlink mono', text: `t${s.t ?? s.turn}`, onclick: () => jump(s.turn) }),
          el('b', { text: s.kind }), el('span', { text: s.detail })))) : el('p', { class: 'dim', text: 'No event in this run mentions it. Try fewer words.' }),
      );
    } catch (err) { toast(err.message, true); }
  }
  $('lifeForm').addEventListener('submit', (e) => { e.preventDefault(); traceFact(); });

  /* ---------------------------------------------------------------- leakage */

  function renderLeakage({ leakage: l }) {
    if (!l.cells.length) { put('leakBox', el('p', { class: 'dim', style: 'margin-top:16px;', text: 'No memories were read in this run.' })); return; }
    const head = el('tr', {}, el('th', { text: 'Memory (home scope)' }), ...l.scopes.map((s) => el('th', { class: 'mono', text: s })));
    const rows = l.memories.map((m) => el('tr', {},
      el('td', { title: m.text }, el('div', { class: 'mono dim', style: 'font-size:11px;', text: `${m.id} · ${m.home}` }), el('div', { class: 'ellip', style: 'max-width:340px;', text: m.text })),
      ...l.scopes.map((s) => {
        const c = l.cells.find((x) => x.scope === s && x.memory_id === m.id);
        if (!c) return el('td', {}, el('span', { class: 'sim-cell is-none' }));
        return el('td', {}, el('button', { type: 'button', class: `sim-cell ${c.kind === 'leak' ? 'is-leak' : c.kind === 'crossover' ? 'is-cross' : 'is-home'}`, title: `${c.reads} read(s) at turn ${c.turns.join(', ')}${c.kind ? ` · ${c.kind}` : ''}`, text: String(c.reads), onclick: () => jump(c.turns[0]) }));
      })));
    put('leakBox', 
      el('div', { class: 'sim-legend' }, el('span', {}, el('i', { class: 'sim-cell is-home' }), 'read in its home scope'), el('span', {}, el('i', { class: 'sim-cell is-cross' }), 'another agent read it'), el('span', {}, el('i', { class: 'sim-cell is-leak' }), 'leak: another user, or private memory in a shared chat')),
      el('div', { class: 'tbl-wrap', style: 'margin-top:12px;' }, el('table', { class: 'tbl sim-matrix' }, el('thead', {}, head), el('tbody', {}, ...rows))),
      l.incidents.length ? el('div', { class: 'sim-incidents' }, el('div', { class: 'eb', style: 'font-size:11px;', text: `${l.leaks} leak(s), ${l.crossovers} cross-agent read(s)` }),
        ...l.incidents.slice(0, 20).map((i) => el('div', { class: `sim-incident is-${i.kind}` }, el('button', { type: 'button', class: 'sim-turnlink mono', text: `t${i.turn}`, onclick: () => jump(i.turn) }), el('span', { text: `${i.memory_id} from ${i.home} read by ${i.read_by}: "${i.text.slice(0, 120)}"` })))) : el('p', { class: 'ok', style: 'margin-top:12px;', text: 'No reads crossed a scope boundary.' }),
    );
  }

  /* ---------------------------------------------------------------- budget */

  function renderBudget({ budget }) {
    if (!budget.length) { put('budgetBox', el('p', { class: 'dim', style: 'margin-top:16px;', text: 'No context was built yet.' })); return; }
    const w = 760, h = 260, pad = { l: 48, r: 12, t: 12, b: 28 };
    const cap = budget.find((b) => b.cap)?.cap ?? null;
    const max = Math.max(...budget.map((b) => b.total), cap ?? 0, 1) * 1.08;
    const x = (i) => pad.l + (budget.length === 1 ? (w - pad.l - pad.r) / 2 : (i / (budget.length - 1)) * (w - pad.l - pad.r));
    const y = (v) => pad.t + (1 - v / max) * (h - pad.t - pad.b);
    const layer = (lo, hi, cls, label) => {
      const top = budget.map((b, i) => `${x(i)},${y(hi(b))}`);
      const bottom = budget.map((b, i) => `${x(i)},${y(lo(b))}`).reverse();
      return svg('polygon', { points: [...top, ...bottom].join(' '), class: cls }, svg('title', {}, document.createTextNode(label)));
    };
    const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => Math.round(max * f));
    const chart = svg('svg', { viewBox: `0 0 ${w} ${h}`, class: 'sim-area', role: 'img', 'aria-label': 'Context composition per turn' },
      ...ticks.map((v) => svg('g', {}, svg('line', { x1: pad.l, x2: w - pad.r, y1: y(v), y2: y(v), class: 'sim-area__grid' }), svg('text', { x: pad.l - 6, y: y(v) + 4, 'text-anchor': 'end', class: 'sim-spark__label' }, document.createTextNode(v.toLocaleString())))),
      layer(() => 0, (b) => b.system, 'sim-area__sys', 'system prompt'),
      layer((b) => b.system, (b) => b.system + b.memory, 'sim-area__mem', 'recalled memories'),
      layer((b) => b.system + b.memory, (b) => b.total, 'sim-area__conv', 'conversation'),
      cap ? svg('line', { x1: pad.l, x2: w - pad.r, y1: y(cap), y2: y(cap), class: 'sim-area__cap' }) : null,
      cap ? svg('text', { x: w - pad.r, y: y(cap) - 5, 'text-anchor': 'end', class: 'sim-spark__label' }, document.createTextNode(`cap ${cap}`)) : null,
      ...budget.map((b, i) => svg('g', {},
        b.truncated || b.core_truncated ? svg('circle', { cx: x(i), cy: y(b.total), r: 5, class: 'sim-area__cut' }, svg('title', {}, document.createTextNode(`t${b.turn}: ${b.truncated ? `${b.truncated} tokens over the cap` : ''}${b.core_truncated ? ` MEMORY.md ${b.core_truncated} chars over` : ''}`))) : null,
        svg('text', { x: x(i), y: h - 8, 'text-anchor': 'middle', class: 'sim-spark__label' }, document.createTextNode(`t${b.turn}`)))));
    put('budgetBox', 
      el('div', { class: 'sim-legend', style: 'margin-top:16px;' }, el('span', {}, el('i', { class: 'sim-ctx__sw is-sys' }), 'system prompt'), el('span', {}, el('i', { class: 'sim-ctx__sw is-mem' }), 'recalled memories'), el('span', {}, el('i', { class: 'sim-ctx__sw is-conv' }), 'conversation'), el('span', {}, el('i', { class: 'sim-area__dot' }), 'truncation')),
      chart,
      el('p', { class: 'sim-desc', text: `Memory takes ${Math.round(budget.reduce((n, b) => n + b.memory, 0) / Math.max(budget.reduce((n, b) => n + b.total, 0), 1) * 100)}% of context on average. ${budget.some((b) => b.truncated) ? `Truncation starts at turn ${budget.find((b) => b.truncated).turn}.` : 'No context truncation.'}` }),
    );
  }

  /* ---------------------------------------------------------------- contracts */

  let exampleLoaded = false;
  async function loadContractsExample() {
    if (exampleLoaded) return;
    exampleLoaded = true;
    try { $('contractsText').value = (await api('/api/contracts/example')).yaml; } catch { /* leave empty */ }
  }
  $('contractsBtn').addEventListener('click', async () => {
    try {
      const r = await api(`/api/runs/${current.run.id}/contracts`, { yaml: $('contractsText').value });
      put('contractsBox', 
        el('div', { class: `sim-life__head`, style: 'margin-top:16px;' }, el('b', { text: `${r.passed} of ${r.total} contracts hold` }), el('span', { class: r.ok ? 'ok' : 'bad', text: r.ok ? 'Green check' : 'Red check' })),
        ...r.results.map((c) => el('div', { class: `sim-check ${c.pass ? 'is-pass' : 'is-fail'}`, style: 'cursor:default;' },
          el('span', { class: 'sim-check__icon', text: c.pass ? '✓' : '✗' }), el('b', { text: c.name }), el('span', { class: 'mono dim', text: c.assert }),
          el('span', { style: 'flex-basis:100%;font-size:13px;', text: c.detail }), ...(c.pass ? [] : turnLinks(c.turns)))),
      );
    } catch (err) { toast(err.message, true); }
  });

  /* ---------------------------------------------------------------- explain */

  function renderExplainSuggestions() {
    const qs = [];
    const failed = (current.run.meta?.checks ?? []).find((c) => !c.pass);
    if (failed) qs.push(failed.kind === 'forbid' ? `Why did "${failed.text}" leak at turn ${failed.turn}?` : `Why was "${failed.text}" missing at turn ${failed.turn}?`);
    const cut = current.events.find((e) => e.type === 'truncate');
    if (cut) qs.push(`Why did turn ${cut.turn} drop ${cut.payload.over_by} ${cut.payload.unit ?? 'tokens'}?`);
    qs.push('Which architecture would have kept these facts?', 'Suggest a contract to catch the problems in this run.');
    put('explainSuggest', ...qs.slice(0, 4).map((q) => el('button', { type: 'button', class: 'tag', text: q, onclick: () => { $('explainQ').value = q; } })));
  }
  $('explainForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = $('explainQ').value.trim();
    if (!q) return;
    $('explainBtn').disabled = true;
    const pending = window.memsim.thinking();
    put('explainBox', el('div', { class: 'sim-explain__q', text: q }), pending);
    try {
      const { answer } = await api(`/api/runs/${current.run.id}/explain`, { question: q });
      pending.replaceWith(el('div', { class: 'msg-a' }, window.memsim.mark(36), el('div', { class: 'card' }, ...answer.split(/\n\s*\n/).map((p) => el('p', { text: p.trim() })))));
    } catch (err) { pending.replaceWith(el('p', { class: 'bad', text: err.message })); }
    $('explainBtn').disabled = false;
  });

  /* ---------------------------------------------------------------- actions */

  $('rerunBtn').addEventListener('click', async () => {
    if (!current) return;
    try {
      const { runId } = await api(`/api/runs/${current.run.id}/rerun`, { architecture: $('rerunArch').value, cap: current.run.meta?.options?.budget?.cap ?? '' });
      toast(`Re-running "${current.run.name}" under ${archName($('rerunArch').value)}.`);
      await loadRuns();
      $('diffA').value = current.run.id;
      $('diffB').value = runId;
      openRun(runId, { follow: true });
    } catch (err) { toast(err.message, true); }
  });

  $('compareBtn').addEventListener('click', () => {
    $('diffA').value = current.run.id;
    const sibling = runs.find((r) => r.id !== current.run.id && r.scenario && r.scenario === current.run.scenario && r.status === 'complete');
    if (sibling) $('diffB').value = sibling.id;
    $('diffCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
    if (sibling) runDiff();
  });

  /* ================================================================ diff */

  function fillDiffSelects() {
    const keepA = $('diffA').value, keepB = $('diffB').value;
    const opts = () => runs.filter((r) => r.status !== 'running').map((r) => el('option', { value: r.id, text: `${r.name} · ${runLabel(r)} · ${timeAgo(r.created_at)}` }));
    put('diffA', ...opts());
    put('diffB', ...opts());
    if (keepA) $('diffA').value = keepA;
    if (keepB) $('diffB').value = keepB; else if (runs[1]) $('diffB').value = runs.filter((r) => r.status !== 'running')[1]?.id ?? '';
  }

  async function runDiff() {
    const a = $('diffA').value, b = $('diffB').value;
    if (!a || !b || a === b) return toast('Pick two different runs.', true);
    try {
      const d = await api(`/api/diff?a=${a}&b=${b}`);
      const side = (s, tag) => el('div', { class: 'soft sim-diffside' },
        el('div', { class: 'eb', style: 'font-size:11px;', text: `Run ${tag}` }), el('b', { text: s.label }),
        el('div', { class: 'sim-diffstats' }, el('span', { text: `checks ${s.score?.total ? `${s.score.passed}/${s.score.total}` : '-'}` }), el('span', { text: `${s.memories ?? '-'} memories` }), el('span', { text: `peak ${s.peak.toLocaleString()} tokens` }), el('span', { text: `${s.leaks} leak(s)` }), el('span', { text: `${s.llm_calls ?? '-'} Claude calls` })));
      const bucket = (title, list, cls) => el('div', { class: `sim-bucket ${cls}` }, el('b', { text: `${title} (${list.length})` }),
        ...(list.length ? list.map((f) => el('div', { class: 'mono', text: `t${f.turn} ${f.kind === 'forbid' ? 'kept out' : 'recall'} "${f.text}"` })) : [el('div', { class: 'dim', text: 'none' })]));
      put('diffBox', 
        d.same_scenario ? null : el('p', { class: 'sim-desc', text: 'These runs played different scenarios, so only overall numbers are comparable.' }),
        el('div', { class: 'sim-diffsides' }, side(d.a, 'A'), side(d.b, 'B')),
        el('div', { class: 'sim-verdicts' }, el('div', { class: 'eb', style: 'font-size:11px;', text: 'Verdict' }), ...d.verdicts.map((v) => el('div', { class: 'sim-verdict', text: v }))),
        el('div', { class: 'sim-buckets' }, bucket('Kept by both', d.facts.both, 'is-both'), bucket('Only A', d.facts.only_a, 'is-a'), bucket('Only B', d.facts.only_b, 'is-b'), bucket('Lost by both', d.facts.neither, 'is-none')),
        d.overlay.length ? el('div', { class: 'sim-sparkwrap' }, el('div', { class: 'eb', style: 'font-size:11px;', text: 'Context size per turn (A solid, B dashed)' }), overlayChart(d.overlay)) : null,
        el('div', { class: 'sim-diffsides' },
          el('div', {}, el('div', { class: 'eb', style: 'font-size:11px;', text: 'A: truncations and leaks' }), ...(d.events.a.length ? d.events.a.map((e) => el('div', { class: 'mono sim-diffev', text: `t${e.turn} ${e.kind} · ${e.detail}` })) : [el('div', { class: 'dim', text: 'none' })])),
          el('div', {}, el('div', { class: 'eb', style: 'font-size:11px;', text: 'B: truncations and leaks' }), ...(d.events.b.length ? d.events.b.map((e) => el('div', { class: 'mono sim-diffev', text: `t${e.turn} ${e.kind} · ${e.detail}` })) : [el('div', { class: 'dim', text: 'none' })]))),
      );
    } catch (err) { toast(err.message, true); }
  }
  $('diffForm').addEventListener('submit', (e) => { e.preventDefault(); runDiff(); });

  function overlayChart(rows) {
    const w = 760, h = 180, pad = { l: 48, r: 12, t: 10, b: 24 };
    const max = Math.max(...rows.flatMap((r) => [r.a?.total ?? 0, r.b?.total ?? 0]), 1) * 1.1;
    const x = (i) => pad.l + (rows.length === 1 ? (w - pad.l - pad.r) / 2 : (i / (rows.length - 1)) * (w - pad.l - pad.r));
    const y = (v) => pad.t + (1 - v / max) * (h - pad.t - pad.b);
    const line = (key, cls) => svg('polyline', { points: rows.map((r, i) => (r[key] ? `${x(i)},${y(r[key].total)}` : null)).filter(Boolean).join(' '), class: cls });
    return svg('svg', { viewBox: `0 0 ${w} ${h}`, class: 'sim-area', role: 'img', 'aria-label': 'Context size per turn for both runs' },
      svg('line', { x1: pad.l, x2: w - pad.r, y1: y(0), y2: y(0), class: 'sim-area__grid' }),
      svg('text', { x: pad.l - 6, y: y(max / 1.1) + 4, 'text-anchor': 'end', class: 'sim-spark__label' }, document.createTextNode(Math.round(max / 1.1).toLocaleString())),
      line('a', 'sim-line-a'), line('b', 'sim-line-b'),
      ...rows.map((r, i) => svg('text', { x: x(i), y: h - 6, 'text-anchor': 'middle', class: 'sim-spark__label' }, document.createTextNode(`t${r.turn}`))));
  }

  /* ================================================================ boot */

  loadCatalog().catch((err) => toast(err.message, true));
  loadRuns().then((list) => {
    const q = new URLSearchParams(location.search);
    if (q.get('run')) openRun(q.get('run')).catch(() => toast('That run could not be opened.', true));
    else if (list[0]) openRun(list[0].id);
  }).catch((err) => toast(err.message, true));
})();
