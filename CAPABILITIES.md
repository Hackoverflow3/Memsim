# memsim: what the website can do

*Status as of November 29, 2026*

memsim is a console for seeing what an AI agent's memory does: what it remembers, what it dropped, and whether a fact leaked across users. The product vision is in [MEMSIM_IDEA.md](MEMSIM_IDEA.md).

**In one line:** everything in the vision works today: six simulated memory architectures, eight scenarios with ground truth, the trace viewer and analysis views, re-run and diff, memory contracts in the UI and in CI, transcript import, live adapters with shadow mode, and the Memory Agent chat, behind full accounts, security and an audit trail. Section 11 lists what is still limited.

---

## 1. Running it

```
npm ci --legacy-peer-deps     # once
node server/server.mjs        # then open http://localhost:3000
```

- Dependencies: the Claude Agent SDK (Claude calls), `@huggingface/transformers` (local embedding model, downloads ~23 MB once), and the real `mem0ai` library with `better-sqlite3` and `@langchain/core`. Accounts, auth and the server use Node's built-in modules.
- Data lives in one SQLite file: `db/memsim.db`. It upgrades itself on startup.
- Optional settings go in `.env` (copy `.env.example`): `PUBLIC_URL`, `PORT`, `ADMIN_EMAILS`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `RESEND_API_KEY`, `MAIL_FROM`.

| Command | Does |
|---|---|
| `npm test` | Offline test suite (architectures, analysis, contracts, adapters) |
| `npm run sim -- scenarios/<file>.json --architecture <id>` | Run a scenario from the command line (`--engine real`, `--algorithm v2`, `--embedder lexical`, `--cap N`, `--switch-at N --switch-to <id>`, `--contracts file.yaml`) |
| `npm run contracts -- memsim.contracts.yaml traces/*.trace.json` | Check contracts against trace files; exits 1 on a failure |
| `npm run export -- <run id> --out traces/<name>.trace.json` | Export a stored run as a portable trace file |
| `node adapters/live-e2e.check.mjs` | Manual end-to-end check of live ingest against a running server |

---

## 2. Look and feel

- Inter for text and JetBrains Mono for code; a deep-teal (`#0F766E`) and green-black (`#0E1F1D`) palette with an amber (`#F59E0B`) accent, rounded cards and pill buttons.
- The logo is a green-black tile with a white "m" and an amber recall dot.
- **Light and dark mode:** follows your system by default; switch with the sun/moon button in every header, or pick System / Light / Dark under Settings → Appearance (saved per browser, applied before the page draws so it never flashes).
- Console pages share a sticky top bar (Home, Memory Agent, Simulator, Settings, your name and Sign out) and a **Memory Agent side panel**.
- While the AI is thinking, the logo draws itself inside a reply-shaped bubble with a cycling status line.
- Respects the system "reduce motion" setting. Shared styles live in `web/brand.css`.

---

## 3. Public pages (no sign-in needed)

| Page | What it does |
|---|---|
| **Landing** (`/`) | Product page: the simulator, the six architectures, the views, the trace format, contracts, live adapters and pricing. The pictures are illustrations, not live data. If you're signed in, every button goes straight to the console. |
| **Sign in** (`/signin`) | Tabs for **Sign in**, **Create account** and **Reset password**, plus **Continue with Google**. |
| **Reset password** (`/reset?token=...`) | Choose a new password from a reset link. On success you're signed in and signed out everywhere else. |

---

## 4. Accounts and sign-in

- **Email and password:** sign up, sign in, sign out.
- **Google sign-in:** works once you add your Google client ID and secret to `.env`. It creates an account or joins an existing one with the same email, and can be linked or unlinked from Settings.
- **Forgot password:** a single-use link valid for 30 minutes. With `RESEND_API_KEY` and `MAIL_FROM` set it is **emailed through Resend**; a failed send is logged and audited. Without them the server runs in **dev mode** and shows the link in the browser (the startup log says which mode is on). Never run a public server in dev mode.
- **Sessions:** last 7 days; Settings lists every signed-in device and can sign out any one or all others.
- **Change password** (signs out other devices) and **delete account** (removes the account, sessions, chats, runs and API tokens; the audit trail is kept).

---

## 5. Security

- Passwords hashed with scrypt. Session, reset and API tokens stored only as SHA-256 hashes.
- **Lockout:** 5 wrong passwords in 15 minutes locks the account temporarily.
- **Rate limits** on sign-in attempts, chat messages and trace explanations.
- Cross-site requests refused (origin + JSON checks); security headers on every page.
- Sign-in errors don't reveal whether an email has an account.
- Google sign-in uses state, nonce and PKCE.
- Runs are private to their owner; exported traces drop the owner's id.

---

## 6. Audit trail

An **append-only `audit_log` table**: database triggers refuse to edit or delete rows. It records:

- **Sign-in:** sign-ins (including failures and lockouts), sign-ups, sign-outs, Google sign-in, link and unlink
- **Passwords and mail:** reset requests, resets, password changes, failed email sends
- **Account:** profile edits, session revokes, account deletion
- **Chat:** messages (with timing) and deletions
- **Runs:** starts, imports, uploads, re-runs, explanations, exports, deletions
- **API tokens and live ingest:** token create / revoke, live run start / finish
- **Pages and blocked requests:** console page views (including denied), cross-site requests, rate limits

Each row stores time, user, email, action, outcome (ok / fail / denied), IP, browser and a small detail record. Passwords and tokens are never logged. **Your activity** in Settings shows your own; the **Audit log** (admins: `ADMIN_EMAILS`, or the first account) shows the whole system, filterable by action, email and outcome.

---

## 7. The console (`/app/`, sign-in required)

### Memory Agent chat
- Replies from **Claude Opus 5.5** through the Claude Code login on this machine, so it runs on your **Claude subscription**, not an API key.
- Recommends architectures, explains tradeoffs and suggests a scenario and architecture to simulate.
- Saved chats in the sidebar; follow-ups keep the last 40 messages of context.

### Home
Greeting, your simulation count and checks passed, recent runs (click to open), and the six architectures (all available). Search highlights matching architectures.

### Simulator

**Start a run** from one of three sources:
- **Scenario:** one of the eight below.
- **Import transcript:** paste a plain-text (`user:` / `assistant:` lines, `---` for a new session) or JSON conversation, up to 200 turns.
- **Upload trace:** a `memsim-trace/1` file exported from memsim or produced elsewhere, viewed as-is.

Options: architecture, a **context budget** (tokens; overflow is truncated and recorded), and **switch architecture mid-run** at a chosen turn (the store is carried over). For Mem0, pick the engine (*Simulated* or the *real `mem0ai` library*) and algorithm (*v3* additive or *v2* add / update / delete). Runs execute in the background with live Claude calls on your subscription and fill in as you watch.

**The six architectures** (`server/memory/`):

| Architecture | How it stores and recalls |
|---|---|
| **Tiered files** | `MEMORY.md` core file loaded every turn (capped, so old lines truncate), dated session logs, periodic distill. Scoped per user and agent. |
| **Mem0** | Facts extracted per exchange, embedded, de-duplicated; entity linking and hybrid semantic + keyword + entity search. Simulated or the real library. |
| **Zep / Graphiti** | Temporal graph: dated edges that expire instead of being overwritten, with ingestion lag before a write is readable. |
| **Cognee** | Document chunks plus extracted triplets in one shared knowledge base, scoped per user. |
| **A-MEM** | Linked notes that evolve each other. Unscoped by design, which the leakage view makes visible. |
| **Hybrid** | A small core file in front for control, a fact index behind it for scale, with strict scopes. |

**Scenarios** (`scenarios/`, each with expected and forbidden facts per turn): Cold handoff, Blind-child probe, Round-trip memory, Group-chat gate, Skill collision, Fan-out runaway, Token budget, Support agent with two customers.

**Your runs:** status, architecture, checks passed and memory count; open, delete, re-run or compare.

**Run viewer tabs:**
- **Replay:** turn scrubber with play / step; the conversation (sessions, sub-agent spawns and returns), the memory store as it stood at that turn (new / updated / deleted / recalled, with scores), and the context window against the cap with what was truncated.
- **Summary:** facts stored, recalled and dropped, leaks, crossovers, truncations, peak context and LLM calls, each linked to its turn.
- **Fact lifecycle:** each memory's path from said to extracted, written, read, updated, truncated or deleted.
- **Leakage map:** memories against the scopes that read them; a cell outside its home scope is a leak (another user or chat) or a crossover (another agent), with the turn and read.
- **Budget over time:** context composition per turn (system, recalled memory, conversation) against the cap.
- **Contracts:** paste YAML contracts and check them against this run, with failing turns linked.
- **Explain:** ask a question ("why did turn 12 drop that fact?") and Claude answers from the trace.

**Re-run** replays the same conversation under another architecture (record & replay). **Compare / Diff** puts two runs side by side: facts kept by both, by one, or lost by both, plus recall, leakage and context-size verdicts. **Export** downloads the run as a trace file.

### Settings
Profile, password, Google link, appearance, **API tokens** (create, shown once; revoke; up to 10), sessions, your activity, audit log (admins), delete account.

---

## 8. Memory contracts and CI

Contracts are plain YAML, one assertion each:

```yaml
contracts:
  - name: no private memory in group bindings
    assert: MEMORY.md never read when session.kind == group
  - name: context stays within the model window
    assert: context.total <= 25000 on every turn
```

Supported forms: `context.<total|memory|conversation> <= N on every turn`, `memories <= N`, `truncations <= N`, `no leaks`, `no crossovers`, `checks pass`, `"<text>" is recalled at turn N`, `"<text>" is never read`, `<target> never read when session.kind == group`, `every fact in child.facts_learned is recallable in next session`, `write_to_readable_turns <= N for P% of writes` (simulations) and `write_to_readable_ms <= N for P% of writes` (live adapters).

`memsim.contracts.yaml` holds six contracts that pass on the recorded traces in `traces/`. `.github/workflows/memsim.yml` runs the tests and the contracts on every push and pull request; a failing contract fails the check and prints the turn and memory.

---

## 9. Live adapters (`adapters/`)

Stream traces from a real agent into memsim with an API token from Settings:

- **`client.mjs`** — `MemsimClient`: `start`, `turn`, `session`, `emit`, `flush`, `finish({ shadow })`. Events are batched.
- **`mem0.mjs`** — `traceMem0(memory, client)` wraps a Mem0 instance so every `add` and `search` becomes write and read events; optionally measures write-to-readable lag in milliseconds.
- **`files.mjs`** — `watchMemoryDir(dir, client)` watches a memory-files directory (e.g. `MEMORY.md`) and records edits as delete + add writes. Also runs as a CLI.

**Shadow mode:** `finish({ shadow: '<architecture>' })` re-runs the live conversation under another architecture on the server, so you can diff what switching would gain.

---

## 10. Data stored (SQLite) and API

| Table | Holds |
|---|---|
| `users`, `sessions`, `password_resets` | Accounts, signed-in devices, hashed reset tokens |
| `audit_log` | The append-only trail |
| `chats`, `chat_messages` | Saved Memory Agent conversations |
| `api_tokens` | Hashed API tokens for live ingest |
| `runs`, `events` | Traces: one run per simulation, import, upload or live session (owner, producer, architecture, options, summary, checks) and its ordered events: turn, session, spawn, return, extract, write, read, truncate |

| Method | Path | Access | Purpose |
|---|---|---|---|
| GET | `/api/config` | public | Which sign-in methods are on |
| POST | `/api/signup`, `/api/signin`, `/api/forgot`, `/api/reset` | public | Accounts and password reset |
| POST | `/api/signout` | signed in | Sign out |
| GET | `/api/me`, `/api/account/sessions`, `/api/account/activity` | signed in | Current user, devices, own audit trail |
| POST | `/api/account/profile`, `/password`, `/delete`, `/google/unlink`, `/sessions/revoke`, `/sessions/revoke-others` | signed in | Account changes |
| GET / POST | `/api/account/tokens`, `/api/account/tokens/revoke` | signed in | List, create, revoke API tokens |
| GET | `/api/chats`, `/api/chats/:id` · POST `/api/chat`, `/api/chats/:id/delete` | signed in | Memory Agent chats |
| GET | `/api/architectures`, `/api/scenarios`, `/api/contracts/example` | signed in | Catalogs |
| GET | `/api/runs`, `/api/runs/:id`, `/api/runs/:id/analysis`, `/lifecycle`, `/export` | signed in | Runs, trace, analysis views, download |
| GET | `/api/diff?a=&b=` | signed in | Compare two runs |
| POST | `/api/runs`, `/api/runs/import`, `/api/runs/upload` | signed in | Start a simulation, import a transcript, upload a trace |
| POST | `/api/runs/:id/rerun`, `/contracts`, `/explain`, `/delete` | signed in | Re-run, check contracts, explain, delete |
| POST | `/api/ingest/runs`, `/api/ingest/runs/:id/events`, `/api/ingest/runs/:id/finish` | API token | Live adapter ingest (with optional shadow re-run) |
| GET | `/api/admin/audit` | admin | Whole-system audit log |
| GET | `/auth/google`, `/auth/google/callback` | public | Google sign-in |

---

## 11. Known limits

| Area | Note |
|---|---|
| Hosting for other users | Claude calls run on your personal Claude subscription, which is fine for you but not for serving other people. That needs an Anthropic API key. |
| Simulations are simulations | Tiered files, Graphiti, Cognee, A-MEM and Hybrid are memsim's re-implementations of each pattern, not the vendors' libraries (only Mem0 has a real-library engine). Simulated lag is measured in turns; live adapters measure milliseconds. |
| LLM variance | Runs call Claude, so results can differ between runs; for example, whether Cognee leaks in a given scenario isn't deterministic. |
| Scenario dates | Scenario facts are dated November 2026, which is now in the past, so Claude sometimes comments on the dates. |
| Live adapters | Ready-made adapters exist for Mem0 and memory-files directories; other stores need a few lines with `MemsimClient`. |
| Team and Enterprise plans | Billing, SSO and retention controls are not built. |
| Concurrency | One run at a time per user, two at once on the server. |
