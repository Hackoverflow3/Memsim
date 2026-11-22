-- memsim trace store: SQLite schema
-- Language-neutral: any app (Node, Python, etc.) can read this DB.
--
-- Design: the trace is the product's one primitive (see MEMSIM_IDEA.md §2).
-- A `run` is one producer output (a simulator run, a live session, or an
-- imported transcript). Its trace is an ordered list of `events`.
-- Event-specific detail lives in a JSON `payload` so the format can grow
-- without schema migrations, but the common, queryable fields (run, order,
-- time, turn, type) are real columns so we can index and filter fast.

PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;   -- better concurrent reads; safe for a server

-- ---------------------------------------------------------------------------
-- schema_meta: so we can evolve the format safely later.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS schema_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT OR IGNORE INTO schema_meta (key, value) VALUES ('schema_version', '1');

-- ---------------------------------------------------------------------------
-- runs: one producer output. The thing a user opens, scrubs, and diffs.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS runs (
  id            TEXT PRIMARY KEY,                 -- uuid / nanoid
  name          TEXT NOT NULL,                    -- human label
  producer      TEXT NOT NULL                     -- where the trace came from
                  CHECK (producer IN ('simulator', 'live', 'import')),
  architecture  TEXT,                             -- 'tiered-files','mem0','graphiti',...
  scenario      TEXT,                             -- scripted scenario id, if any
  status        TEXT NOT NULL DEFAULT 'complete'  -- lifecycle of the run itself
                  CHECK (status IN ('running', 'complete', 'error')),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  snapshot_uri  TEXT,                             -- where the store snapshot lives (file/bucket), nullable
  meta          TEXT NOT NULL DEFAULT '{}'        -- JSON: anything else about the run
                  CHECK (json_valid(meta))
);

CREATE INDEX IF NOT EXISTS idx_runs_created   ON runs (created_at);
CREATE INDEX IF NOT EXISTS idx_runs_arch      ON runs (architecture);

-- ---------------------------------------------------------------------------
-- events: the ordered trace. One row per trace event.
--   type is the primitive from the spec: turn/spawn/return/extract/write/
--   read/truncate/session. payload holds the event-specific fields as JSON.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS events (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id   TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  seq      INTEGER NOT NULL,                      -- order within the run (0,1,2,...)
  t        REAL,                                  -- sim/clock time (e.g. 12.2), nullable
  turn     INTEGER,                               -- turn number this event belongs to, nullable
  type     TEXT NOT NULL
             CHECK (type IN ('turn','spawn','return','extract',
                             'write','read','truncate','session')),
  payload  TEXT NOT NULL DEFAULT '{}'             -- JSON: event-specific detail
             CHECK (json_valid(payload)),
  UNIQUE (run_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_events_run_seq ON events (run_id, seq);
CREATE INDEX IF NOT EXISTS idx_events_type    ON events (run_id, type);
CREATE INDEX IF NOT EXISTS idx_events_turn    ON events (run_id, turn);
