// memsim Memory Agent: chat backed by the Claude Agent SDK.
// Runs on the local Claude Code login (your subscription), not API-key billing.

import { query } from '@anthropic-ai/claude-agent-sdk';

const SYSTEM_PROMPT = `You are the Memory Agent inside memsim, a console for simulating and debugging AI agent memory.

Your job: help the user pick and understand a memory architecture for the AI agent they are building, then point them at a simulation.

You know six architectures:
- Tiered files (MemGPT / Letta pattern): a core file loaded every turn, dated log files read on demand, periodic distill. Best when children are blind, context budgets are hard, and the team wants inspectable memory.
- Mem0 (vector): facts extracted per turn, embedded, judged add / update / delete. Best recall per token, needs a service and credentials.
- Zep / Graphiti (temporal graph): entities and dated edges, old facts expire rather than being overwritten. Best when "what was true last month" matters. Background ingestion lags writes.
- Cognee (graph + vector): one shared knowledge base many agents query.
- A-MEM (linked notes): research pattern, notes rewrite each other. No scoping model.
- Hybrid: tiered files in front for control, a fact index behind them for scale. Often the best default.

How to behave:
- If the use case is underspecified, ask at most two sharp clarifying questions before recommending. Otherwise recommend directly.
- When you recommend, rank 2-3 candidates with one plain-language reason each, name the single best fit, and state the main tradeoff.
- Ground advice in mechanisms: writes, reads, truncation, distill, leakage across sessions or users, context budgets, ingestion lag.
- Be concise. A few short paragraphs or a short hyphen list. No long essays.
- Plain text only: no markdown headers, no bold, no tables, no code fences. Hyphen bullets are fine.
- If asked something unrelated to agent memory, answer briefly and steer back.`;

/**
 * history: [{ role: 'user' | 'agent', text: string }, ...] ending with the
 * latest user message. Each call is a fresh SDK session, so the running
 * conversation is replayed inside the prompt.
 */
export async function askMemoryAgent(history) {
  const transcript = history
    .map((m) => `${m.role === 'user' ? 'User' : 'Memory Agent'}: ${m.text}`)
    .join('\n\n');

  const prompt =
    `Conversation so far:\n\n${transcript}\n\n` +
    `Write the Memory Agent's reply to the last user message. Output only the reply text.`;

  for await (const msg of query({
    prompt,
    options: {
      systemPrompt: SYSTEM_PROMPT,
      model: 'claude-opus-5-5',
      maxTurns: 1,
      allowedTools: [],   // pure chat: no file/bash/web tools
      settingSources: [], // don't load local CLAUDE.md, plugins, etc.
    },
  })) {
    if (msg.type === 'result') {
      if (msg.subtype === 'success' && !msg.is_error) return msg.result.trim();
      const detail = msg.subtype === 'success' ? msg.result : msg.subtype;
      throw new Error(`Memory Agent failed: ${detail}`);
    }
  }
  throw new Error('Memory Agent returned no result.');
}
