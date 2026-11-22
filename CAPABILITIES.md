# memsim: what the website can do today

*Status as of November 22, 2026*

memsim is a console for seeing what an AI agent's memory does. This file covers what the website does **right now**, and is clear about what is real and what is still a placeholder. The product vision is in [MEMSIM_IDEA.md](MEMSIM_IDEA.md).

**In one line:** accounts, security, the audit trail, the Memory Agent chat and Settings are fully working. The simulator and the dashboard numbers are visual previews waiting for the memory architectures.

---

## 1. Running it

```
node server/server.mjs        # then open http://localhost:3000
```

- One dependency: the Claude Agent SDK (for the chat). Everything else uses Node's built-in modules.
- Data lives in one SQLite file: `db/memsim.db`.
- Optional settings go in `.env` (copy `.env.example`): `PUBLIC_URL`, `PORT`, `ADMIN_EMAILS`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`.

---

## 2. Look and feel

The whole site uses a **Windows 95 / Chicago95 retro theme**:

- Teal desktop, silver 3D windows with navy title bars, beveled buttons that press in, sunken white text fields.
- A **taskbar** on every page with a Start button, one button per open page, and a clock.
- The **Start menu** shows who is signed in and links to every page, plus Sign out.
- Classic 16px scrollbars with arrow buttons, a pixel-style icon set, and the system fonts Tahoma / MS Sans Serif.
- The logo is a navy tile with four memory cells. When the AI is thinking, the cells open, blink one by one and close back into the logo, next to a retro progress bar.
- Respects the system "reduce motion" setting.

---

## 3. Public pages (no sign-in needed)

| Page | What it does |
|---|---|
| **Landing** (`/`) | Retro desktop with one window per section: the product pitch, an animated demo of a simulation, the 6 architectures, the trace format, features, stats and a sign-up prompt. The demo is a scripted animation, not live data. |
| **Sign in** (`/signin`) | "Log On to memsim" dialog with tabs for **Sign in** and **Create account**, a **Forgot password** flow, and **Log on with Google**. |
| **Reset password** (`/reset?token=...`) | Choose a new password from a reset link. Handles expired or used links. |

---

## 4. Accounts and sign-in (fully working)

- **Email and password:** sign up, sign in, sign out.
- **Google sign-in:** works once you add your own Google client ID and secret to `.env`; until then the button explains how to set it up. It:
  - creates a new account, or joins an existing account with the same email
  - can be linked or unlinked from Settings
- **Forgot password:** issues a single-use link valid for 30 minutes. **Dev mode:** no email service is connected yet, so the link appears in the browser instead of being emailed. This must change before going public.
- **Sessions:** last 7 days. Settings lists every signed-in device (browser, IP, last active), and you can sign out any one of them or all others.
- **Change password:** needs your current password, and signs you out on every other device.
- **Delete account:** needs your password. It removes your account, sessions and saved chats; the audit trail is kept.

---

## 5. Security

- Passwords are hashed with scrypt and never stored in plain text.
- Session and reset tokens are stored only as SHA-256 hashes, so a leaked database can't be used to log in.
- **Account lockout:** 5 wrong passwords within 15 minutes locks that account temporarily, even if the next password is right.
- **Rate limits:** 20 sign-in-type attempts per 10 minutes per IP, and 30 chat messages per 10 minutes per user.
- Requests from other websites are refused (CSRF protection), and security headers are set on every page.
- Sign-in error messages don't reveal whether an email has an account.
- Google sign-in uses the standard OAuth checks (state, nonce, PKCE).
- If Google proves you own an email that someone else registered with a password first, that password and its sessions are removed.

---

## 6. Audit trail (fully working)

Everything important is written to an **append-only `audit_log` table**. The database itself refuses to edit or delete rows. Recorded events include:

- **Sign-in:** sign-ins (including failures and lockouts), sign-ups, sign-outs, Google sign-in, link and unlink
- **Passwords:** reset requests, resets, password changes
- **Account:** profile edits, session revokes, account deletion
- **Chat:** chat messages (with timing) and chat deletions
- **Pages:** page views in the console, including denied ones
- **Blocked requests:** cross-site requests and rate limits

Each row stores time, user, email, action, outcome (ok / fail / denied), IP, browser and a small detail record. Passwords and tokens are never logged.

Two places to see it:
- **Your activity** in Settings: everything about your own account.
- **Audit log** in Settings (admins only): the whole system, filterable by action, email and outcome, with "load older" paging. The admins are the emails in `ADMIN_EMAILS`, or if that's empty, the first account created.

---

## 7. The console (`/app/`, sign-in required)

### Memory Agent chat (fully working)
- Real replies from **Claude Opus 5.5**, through the Claude Code login on this machine, so it runs on your **Claude subscription**, not a paid API key.
- Specialised in agent memory: recommends architectures and explains tradeoffs.
- **Saved chats:** every conversation is stored, listed in the sidebar, and can be reopened or deleted.
- Follow-ups keep context: the last 40 messages are sent each time, read from the database.
- Enter sends, Shift+Enter adds a new line, and the example buttons fill in sample questions.
- Limits: messages up to 8,000 characters, one reply in progress at a time.

### Home
- Greets you by name for the time of day.
- The side panel hands your question to the chat.
- Search jumps to a matching simulation or architecture.
- **Placeholder:** the counts, the "Recent simulations" table and the architecture cards are sample data from the design.

### Simulator
- **Placeholder:** a static preview of the three-pane design (conversation, memory store, context window) with sample data. The controls don't run anything yet, because the memory architectures are still to be built.

### Settings (fully working)
Profile (name), password, Google link, sessions, your activity, the audit log (admins) and delete account.

---

## 8. Data stored (SQLite)

| Table | Holds |
|---|---|
| `users` | Accounts: email, name, password hash, Google link, avatar, last sign-in |
| `sessions` | Signed-in devices: hashed token, IP, browser, last seen, expiry |
| `password_resets` | Hashed single-use reset tokens |
| `audit_log` | The append-only trail |
| `chats`, `chat_messages` | Saved Memory Agent conversations |
| `runs`, `events` | Trace storage for simulations (schema ready, not used by the website yet) |

The database upgrades itself on startup (`PRAGMA user_version`).

---

## 9. API

| Method | Path | Access | Purpose |
|---|---|---|---|
| GET | `/api/config` | public | Which sign-in methods are on |
| POST | `/api/signup`, `/api/signin` | public | Create account / sign in |
| POST | `/api/forgot`, `/api/reset` | public | Password reset |
| POST | `/api/signout` | signed in | Sign out |
| GET | `/api/me` | signed in | Current user |
| POST | `/api/account/profile`, `/password`, `/delete`, `/google/unlink` | signed in | Account changes |
| GET | `/api/account/sessions`, `/activity` | signed in | Devices and own audit trail |
| POST | `/api/account/sessions/revoke`, `/revoke-others` | signed in | Sign out devices |
| GET | `/api/chats`, `/api/chats/:id` | signed in | List / open saved chats |
| POST | `/api/chat`, `/api/chats/:id/delete` | signed in | Send a message / delete a chat |
| GET | `/api/admin/audit` | admin | Whole-system audit log |
| GET | `/auth/google`, `/auth/google/callback` | public | Google sign-in |

---

## 10. Not built yet

| Area | Status |
|---|---|
| Memory architectures (Tiered files, Mem0, Graphiti, Cognee, A-MEM, Hybrid) | To be implemented by you |
| Working simulator, scenarios, run summary, fact lifecycle, diff, leakage map, budget view | Depend on the architectures |
| Memory contracts, CI integration, live adapters, transcript import | Not started |
| Email delivery for password resets | Not connected (dev mode shows the link in the browser) |
| Hosting for other users | The chat runs on your personal Claude subscription, which is fine for you but not for serving other people. That needs an Anthropic API key. |
