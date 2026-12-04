// One Claude call through the Claude Agent SDK, on this machine's Claude Code
// login (the user's subscription), with no tools. Shared by the Memory Agent
// chat and the simulated memory architectures.

import { query } from '@anthropic-ai/claude-agent-sdk';

export const DEFAULT_MODEL = 'claude-opus-5-5';

/** Returns Claude's text reply to `prompt` under `system`. Throws on failure. */
export async function askClaude({ system, prompt, model = DEFAULT_MODEL }) {
  for await (const msg of query({
    prompt,
    options: {
      systemPrompt: system,
      model,
      maxTurns: 1,
      allowedTools: [],   // pure text: no file/bash/web tools
      settingSources: [], // don't load local CLAUDE.md, plugins, etc.
    },
  })) {
    if (msg.type === 'result') {
      if (msg.subtype === 'success' && !msg.is_error) return msg.result.trim();
      const detail = msg.subtype === 'success' ? msg.result : msg.subtype;
      throw new Error(`Claude call failed: ${detail}`);
    }
  }
  throw new Error('Claude returned no result.');
}

/** Parses the first JSON object in a model reply, tolerating code fences and stray prose. */
export function parseJsonReply(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end < start) throw new Error(`Expected JSON, got: ${text.slice(0, 200)}`);
  return JSON.parse(text.slice(start, end + 1));
}
