# memsim — Agent Memory, Made Visible

*November 11, 2026*

---

## 1. The idea

**A neutral layer that shows what an AI agent's memory actually does.**

Teams building agents have to pick where memory lives — Mem0, Letta-style files, a Zep/Graphiti graph, Cognee, their own setup — and once it's running they have no idea what the agent remembers, what it dropped, or whether a fact leaked across users. memsim answers both, with the same tool:

1. **Before you commit:** describe the use case to an agent in chat, get a ranked shortlist of memory architectures, then run a conversation through each one and *watch* the data move.
2. **After you ship:** point memsim at the real memory store and watch the same visualization on live traffic — then lock in what memory must do as tests that run in CI.

memsim stores nothing itself. It replays, compares, and tests memory across whatever store a team uses. That neutrality is the product.

### What it is not

- Not a memory store. Mem0, Letta, Zep already exist and compete on recall; memsim sits above them.
- Not general LLM observability. Langfuse and Arize own traces broadly; memsim owns *memory* traces only.

---

## 2. Architecture of the product

Everything runs on one primitive: the **memory trace**.

```
trace = ordered log of
  turn          user / agent message, token count
  spawn         orchestrator → child, with the spawn prompt
  return        child → orchestrator, with facts_learned
  extract       facts pulled from a turn
  write         fact → tier / collection / node, with size
  read          tier / query → facts loaded into context
  truncate      what fell off the context window, and why
  session       boundary (new session, reset, group binding)
```

Three things produce traces, and everything downstream consumes them identically:

| Producer | What it is | When |
|---|---|---|
| **Simulated architectures** | Deterministic in-browser models of Tiered files, Mem0, Zep/Graphiti, Cognee, A-MEM, Hybrid | Phase 1 |
| **Live adapters** | Thin loggers that emit the same trace from a real Mem0 / Graphiti / Letta / plain-file store | Phase 2 |
| **Imported transcripts** | A team pastes or uploads a conversation; memsim runs it through any producer | Phase 1 |

Because the trace is the contract, a visualization built for the simulator works unchanged on production data, and a test written against a simulated trace runs unchanged against a live one.

---

## 3. Simulations

### 3.1 The simulator (Phase 1)

Six architectures modeled faithfully and deterministically. Pick an architecture and a scenario, press play, step or scrub through turns.

**The three panes**

| Pane | Shows |
|---|---|
| **Conversation** (left) | Turns, sessions, spawns, child returns. Scrub to any point. |
| **Memory store** (center) | The store as a live diagram — tiers and budget bars for files, a fact cluster for vectors, entities and dated edges for a graph. Facts appear as they are written; reads light up what was pulled. |
| **Context window** (right) | A literal stacked bar of what was injected this turn — system, bootstrap files, core memory, recalled facts, conversation — with the cap line and the truncated slice in amber. |

Below the store, an **event log** in plain text: `t12.2 write memory/11-11.md +3 lines`, `t12.4 truncate context over cap by 1,104 chars`.

**Scenarios** ship as scripted conversations with known facts, handoffs and traps, so every run has a ground truth to score against:

- Cold handoff · Blind-child probe · Round-trip memory · Group-chat gate · Skill collision · Fan-out runaway · Token budget

**Switch mid-run.** Change architecture at turn 12 and the remaining turns replay under the new model from the same state.

### 3.2 Live simulations (Phase 2)

The same screens, fed by a real store.

**Adapters.** Each is a small library or sidecar that wraps the store's read/write calls and emits trace events — nothing more. Order of implementation:

1. **Plain files** (Markdown tiers, the OpenClaw / Letta-MemFS pattern) — watch the directory, diff files per turn.
2. **Mem0** (self-hosted) — hook `add` / `search` / `update` / `delete`.
3. **Graphiti** — hook episode ingestion and graph queries; surface ingestion lag as a visible gap between write and retrievable.
4. **Letta** — memory block edits and archival reads.
5. Community adapters for anything else, against a published adapter spec.

**Live mode in the UI**

- The conversation pane streams real turns as they happen.
- The store pane reflects the real store's state, polled or pushed.
- The context-window bar is computed from what the adapter saw injected — the real token count, not a model.
- A **lag indicator** per write: time from write to first successful read. This is where background-ingestion stores (Graphiti, Cognee) show their true cost.

**Record and replay.** Every live session is saved as a trace. Any past session can be reopened in the simulator, scrubbed, and — crucially — **re-run under a different architecture** to answer "would Mem0 have kept that fact?"

**Shadow mode.** Run a second architecture's simulation alongside the live store on the same real traffic. The team sees, on production conversations, what they'd gain or lose by switching — without switching.

---

## 4. After the run — the visualizations that matter

A simulation or live session ends with a trace. These are the views built on it.

### 4.1 Run summary

One screen per run: facts introduced · facts stored · facts recalled when needed · facts dropped · leakage events · peak context size · tokens spent on memory per turn · cost estimate. Each number links back to the turn where it happened.

### 4.2 Fact lifecycle

Pick any fact ("deadline = Nov 20") and see its whole life as a timeline: the turn it was said, when it was extracted, where it was written, every time it was read back, when it was distilled or invalidated, and — if it was lost — the exact turn and reason. This is the view that turns "the agent forgot" into "it was truncated at turn 31 because MEMORY.md hit 11.8k."

### 4.3 Diff view

Two traces side by side — two architectures on the same conversation, or one architecture at two settings, or last week's live run vs. this week's.

- **Facts:** kept by both · kept only by A · kept only by B · lost by both
- **Per-turn overlay:** context size, tokens on memory, latency
- **Events:** truncations and leaks, aligned on the turn axis
- One sentence of verdict per difference, generated from the trace ("B lost `owner = Sam` at turn 31; A had distilled it into core at turn 20.")

This is the shareable artifact — the screenshot a team posts to justify a choice.

### 4.4 Leakage map

A matrix of scopes (users, agents, sessions, group bindings) × facts, showing where each fact was readable. Any cell lit outside its home scope is a leak, with the turn and the read that caused it.

### 4.5 Budget over time

Context composition per turn as a stacked area: how much of every turn is memory, how that grows, when truncation starts, and what distill or compaction events did to it. The chart that shows whether memory cost is drifting.

### 4.6 Memory contracts

Plain-YAML assertions evaluated against any trace:

```yaml
contracts:
  - name: facts survive handoff
    assert: every fact in child.facts_learned is recallable in next session
  - name: no private memory in group bindings
    assert: MEMORY.md never read when session.kind == group
  - name: context budget
    assert: context.total <= 25000 on every turn
  - name: ingestion lag
    assert: write_to_readable_ms <= 2000 for 95% of writes
```

Run them in the UI against any run, or in CI against the trace a test suite produces. A failing contract is a red check on the pull request, pointing at the turn and the fact. The seven scenarios in §3.1 are the first contract library.

### 4.7 The agent, pointed at traces

The chat panel's real job is to read a trace and explain it: *why did turn 12 drop 1.1k?* · *which architecture would have kept this fact?* · *would a higher distill frequency have fixed it?* — and to propose a contract when it spots a pattern ("this fact was lost twice in three runs; add an assertion?").

---

## 5. Why this wins

- **Neutral.** Every memory vendor's dashboard shows only its own store. memsim is the referee above them, so the vendors themselves have a reason to link to it.
- **One format, both worlds.** Simulated and live produce the same trace, so the free simulator and the paid production tooling are the same code.
- **Diff and contracts don't exist anywhere.** Nobody lets you run one conversation through two architectures and diff what survived; nobody fails a build on a memory regression.
- **Narrow.** Memory traces only. The incumbents treat memory as one span type among hundreds.

---

## 6. Monetization

| Layer | Model |
|---|---|
| Simulator, diff view, fact lifecycle, explain-the-trace agent | Free, forever — acquisition and authority |
| Memory contracts in CI | Paid, ~$20–50 / seat / month; free for OSS and solo devs |
| Hosted trace history ("did recall degrade over 30 releases?") | Paid add-on |
| Enterprise: SOC 2, SSO, retention, memory-leak audit workflow | Annual contracts |
| Certified vendor adapters | Small, pure-margin line once the trace format is the standard |

Year one is open-source traction. Contracts launch once a few hundred teams use the free tooling and the assertions they keep writing by hand are visible.

---

## 7. Build order

1. **Trace format spec** — the piece everything hangs on. Publish it.
2. **Tiered-files simulation** + the three-pane Simulation screen.
3. **Seven scenarios as contracts**, evaluated against simulated traces.
4. **Mem0 and Graphiti simulations** → **diff view**.
5. **First live adapter** (plain files), then Mem0. Live mode in the UI.
6. **Fact lifecycle, leakage map, budget-over-time** views.
7. **Contracts in CI** (GitHub Action) → shadow mode → hosted history.

---

## 8. Validation

Ask ten teams with agents in production one question: *"When memory went wrong last time, how did you find out?"* If the answer is "a user complained," build the contracts product. If they shrug, ship the simulator open-source and stop there.
