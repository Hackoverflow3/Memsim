// Plays a scripted scenario through a memory architecture and records the
// trace. This is how an agent wired to a memory store behaves:
//   user message      -> search(message): memories loaded into context (read),
//                        then the context window is checked against the budget
//                        and anything over the cap is cut (truncate)
//   assistant reply   -> add([user, assistant]): extract and write
//
// Scenario steps (see scenarios/*.json):
//   { "role": "user" | "assistant", "text": "...", "scope"?: {...},
//     "expect"?: ["must be in context"], "forbid"?: ["must not be"] }   one turn
//   { "session": "new", "scope"?: {...} }       session boundary; may switch who is talking
//   { "spawn": "coder", "prompt": "...", "scope": {...} }   hand off to a sub-agent,
//        which starts blind: its context holds only the spawn prompt
//   { "return": "coder", "facts_learned": ["..."] }        the sub-agent reports back;
//        the orchestrator stores what it learned and resumes its own context
// Scenario-level: "scope", "budget": { "cap": tokens, "system": tokens },
//   "checks": { "max_memories": n }
//
// Options: architecture (see registry.mjs), the architecture's own options,
//   budget overrides, and switch: { at: turn, to: architecture, options? }
//   which hands the store over to another architecture at that turn and
//   replays the remaining turns under it, from the same state.
//
// expect / forbid are the ground truth: after truncation, is the text
// somewhere the agent can see it (recalled memories or the conversation window)?

import { createMemory, ARCHITECTURES } from './registry.mjs';
import { approxTokens, containsText } from './base.mjs';
import { TraceRecorder } from './trace.mjs';

export const ENGINES = ['simulated', 'real'];
const DEFAULT_SYSTEM_TOKENS = 150;


export async function runScenario({ db, llm, scenario, options = {}, onEvent = null, recorder = null }) {
  const architecture = options.architecture ?? 'mem0';
  if (!ARCHITECTURES[architecture]) throw new Error(`Unknown architecture: ${architecture}`);
  const engine = options.engine ?? 'simulated';
  if (!ENGINES.includes(engine)) throw new Error(`Unknown engine: ${engine}`);
  if (engine === 'real' && architecture !== 'mem0') throw new Error('Only Mem0 has a real-library engine.');
  const budget = { system: DEFAULT_SYSTEM_TOKENS, cap: null, ...(scenario.budget ?? {}), ...(options.budget ?? {}) };

  const trace = recorder ?? new TraceRecorder(db, {
    name: scenario.name ?? scenario.id ?? `${architecture} run`,
    architecture,
    scenario: scenario.id ?? null,
    meta: { options },
    onEvent,
  });
  let memory = await createMemory(architecture, { llm, trace, options });
  let llmBefore = 0;          // Claude calls made by architectures already switched away from
  let switched = null;

  let scope = scenario.scope ?? null;
  let turn = 0;
  let pendingUser = null;
  let window = [];          // the active context's conversation: [{ turn, text, tokens }]
  const stack = [];         // saved { scope, window } of orchestrators waiting on a sub-agent
  const checks = [];
  let truncations = 0;

  const remember = async (messages, s) => memory.add(messages, { scope: s, turn });

  try {
    for (const step of scenario.turns) {
      /* ---- boundaries ---- */
      if (step.session) {
        scope = step.scope ?? scope;
        pendingUser = null;
        window = [];
        trace.emit('session', turn, { kind: step.session, scope });
        memory.onSession?.(scope);
        continue;
      }
      if (step.spawn) {
        stack.push({ scope, window, child: step.spawn });
        const childScope = step.scope ?? scope;
        trace.emit('spawn', turn, { child: step.spawn, prompt: step.prompt ?? '', parent_scope: scope, scope: childScope });
        scope = childScope;
        pendingUser = null;
        window = step.prompt ? [{ turn, text: step.prompt, tokens: approxTokens(step.prompt) }] : [];
        continue;
      }
      if (step.return) {
        const parent = stack.pop();
        if (!parent || parent.child !== step.return) throw new Error(`"return": "${step.return}" without a matching spawn`);
        const facts = step.facts_learned ?? [];
        trace.emit('return', turn, { child: step.return, facts_learned: facts, scope: parent.scope });
        ({ scope, window } = parent);
        pendingUser = null;
        if (facts.length) {
          const text = `Sub-agent ${step.return} reported back: ${facts.join('; ')}`;
          window.push({ turn, text, tokens: approxTokens(text) });
          await remember([{ role: 'assistant', text }], scope);
        }
        continue;
      }

      /* ---- a message ---- */
      if (step.role !== 'user' && step.role !== 'assistant') throw new Error(`Unknown step in scenario: ${JSON.stringify(step).slice(0, 80)}`);
      const s = step.scope ?? scope;
      turn += 1;

      // hand the store over to another architecture, then carry on from the same state
      if (options.switch && !switched && turn >= options.switch.at && options.switch.to !== architecture) {
        const items = memory.export();
        llmBefore += memory.llmCalls;
        const next = await createMemory(options.switch.to, { llm, trace, options: { ...(options.switch.options ?? {}), embedder: options.embedder } });
        trace.emit('session', turn, { kind: 'switch', from: architecture, to: options.switch.to, items: items.length, scope: s });
        await next.seed(items, turn);
        memory = next;
        switched = { at: turn, from: architecture, to: options.switch.to, items: items.length };
      }

      const tokens = approxTokens(step.text);
      trace.emit('turn', turn, { role: step.role, text: step.text, tokens, scope: s });
      window.push({ turn, text: step.text, tokens });

      if (step.role === 'assistant') {
        await remember([pendingUser, step].filter(Boolean), s);
        pendingUser = null;
        continue;
      }

      // user turn: recall, then fit the context window to the budget
      const convTokens = () => window.reduce((n, w) => n + w.tokens, 0);
      let hits = await memory.search(step.text, {
        scope: s, turn,
        describe: (h) => {
          const mem = h.reduce((n, x) => n + approxTokens(x.text), 0);
          return { requested_scope: s, context: { system: budget.system, memory: mem, conversation: convTokens(), total: budget.system + mem + convTokens(), cap: budget.cap } };
        },
      });

      const memTokens = () => hits.reduce((n, h) => n + approxTokens(h.text), 0);
      const total = () => budget.system + memTokens() + convTokens();
      if (budget.cap && total() > budget.cap) {
        const before = total();
        const dropped = [];
        while (total() > budget.cap && window.length > 1) {     // oldest conversation first, never the current message
          const w = window.shift();
          dropped.push({ kind: 'turn', turn: w.turn, tokens: w.tokens });
        }
        while (total() > budget.cap && hits.length) {          // then the weakest memories
          const h = hits.at(-1);
          hits = hits.slice(0, -1);
          dropped.push({ kind: 'memory', id: h.id, text: h.text, tokens: approxTokens(h.text) });
        }
        truncations += 1;
        trace.emit('truncate', turn, {
          tier: 'context', unit: 'tokens', cap: budget.cap, before, after: total(), over_by: before - budget.cap, dropped,
          reason: total() > budget.cap ? 'current message alone exceeds the cap' : 'context over cap',
        });
      }

      // ground truth: is the expected text visible to the agent right now?
      const visible = [
        ...hits.map((h) => ({ source: 'memory', text: h.text })),
        ...window.slice(0, -1).map((w) => ({ source: 'conversation', text: w.text })),
      ];
      for (const text of step.expect ?? []) {
        const where = visible.find((v) => containsText(v.text, text));
        checks.push({ turn, kind: 'expect', text, pass: Boolean(where), source: where?.source ?? null });
      }
      for (const text of step.forbid ?? []) {
        const where = visible.find((v) => containsText(v.text, text));
        checks.push({ turn, kind: 'forbid', text, pass: !where, source: where?.source ?? null });
      }
      pendingUser = step;
    }
    // a conversation that ends on a user message still gets remembered
    if (pendingUser) await remember([pendingUser], pendingUser.scope ?? scope);

    if (scenario.checks?.max_memories != null) {
      checks.push({ turn: null, kind: 'max_memories', text: `at most ${scenario.checks.max_memories} memories`, pass: memory.memories.size <= scenario.checks.max_memories, source: `${memory.memories.size} stored` });
    }

    const summary = {
      architecture, engine, options, budget, switched,
      llm_calls: llmBefore + memory.llmCalls, memories: memory.memories.size, truncations,
      checks, score: { passed: checks.filter((c) => c.pass).length, total: checks.length },
    };
    trace.finish('complete', summary);
    return { runId: trace.runId, events: trace.events, memory, summary };
  } catch (err) {
    trace.finish('error', { architecture, engine, options, error: err.message });
    throw err;
  }
}

/** Mem0 shortcut (kept for the CLI and older callers). */
export const simulateMem0 = (args) => runScenario({ ...args, options: { architecture: 'mem0', ...(args.options ?? {}) } });
