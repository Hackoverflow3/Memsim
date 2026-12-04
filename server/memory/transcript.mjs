// Imported transcripts: turn a pasted conversation into a scenario that any
// architecture can replay.
//
// Accepted formats
//   plain text   "User: ..." / "Assistant: ..." lines (also Human, AI, Agent, Bot).
//                Lines without a speaker continue the previous message. A line of
//                "---" or "## Session ..." starts a new session.
//   JSON         [{ "role": "user", "content": "..." }, ...] or { "messages": [...] },
//                with "session" markers allowed as { "session": "new" }.

const USER = /^(user|human|customer|me)\s*:\s*/i;
const AGENT = /^(assistant|ai|agent|bot|claude|gpt)\s*:\s*/i;
const SESSION = /^(-{3,}|#{1,3}\s*session\b.*)$/i;
export const LIMITS = { turns: 200, chars: 4000 };

function fromJson(data) {
  const list = Array.isArray(data) ? data : Array.isArray(data?.messages) ? data.messages : null;
  if (!list) throw new Error('JSON transcripts must be a list of messages or { "messages": [...] }.');
  return list.map((m) => {
    if (m?.session) return { session: 'new' };
    const role = /^(user|human)$/i.test(m?.role ?? '') ? 'user' : /^(assistant|ai|agent|bot|model)$/i.test(m?.role ?? '') ? 'assistant' : null;
    const text = typeof m?.content === 'string' ? m.content : typeof m?.text === 'string' ? m.text : null;
    return role && text ? { role, text } : null;
  }).filter(Boolean);
}

function fromText(text) {
  const out = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (SESSION.test(line)) { out.push({ session: 'new' }); continue; }
    if (USER.test(line)) { out.push({ role: 'user', text: line.replace(USER, '') }); continue; }
    if (AGENT.test(line)) { out.push({ role: 'assistant', text: line.replace(AGENT, '') }); continue; }
    const last = out.at(-1);
    if (last?.role) last.text += `\n${line}`;
    else throw new Error(`Each message needs a speaker, like "User: ..." or "Assistant: ...". Couldn't place: "${line.slice(0, 60)}"`);
  }
  return out;
}

/** Parses a transcript into a scenario. scope: { user_id, ... } the whole conversation belongs to. */
export function transcriptToScenario(input, { name = 'Imported transcript', scope = { user_id: 'imported-user' } } = {}) {
  const raw = String(input ?? '').trim();
  if (!raw) throw new Error('Paste a conversation first.');
  let steps;
  if (raw.startsWith('[') || raw.startsWith('{')) {
    let data;
    try { data = JSON.parse(raw); } catch { throw new Error('That looks like JSON but does not parse.'); }
    steps = fromJson(data);
  } else {
    steps = fromText(raw);
  }
  const turns = [{ session: 'new', scope }];
  let count = 0;
  for (const s of steps) {
    if (s.session) { if (turns.at(-1)?.session !== 'new') turns.push({ session: 'new', scope }); continue; }
    if (!s.text.trim()) continue;
    count += 1;
    if (count > LIMITS.turns) throw new Error(`Transcripts can have at most ${LIMITS.turns} messages.`);
    turns.push({ role: s.role, text: s.text.trim().slice(0, LIMITS.chars) });
  }
  if (!count) throw new Error('No messages found. Use "User:" and "Assistant:" lines, or a JSON list of messages.');
  if (!turns.some((t) => t.role === 'user')) throw new Error('The transcript needs at least one user message.');
  return { id: null, name: String(name).slice(0, 80) || 'Imported transcript', description: 'Imported transcript', scope, turns };
}
