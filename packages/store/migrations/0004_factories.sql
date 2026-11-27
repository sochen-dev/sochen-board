-- Factories: long-running lines that turn incoming work into merged
-- changes, made of workflows (see @sochen/orchestrator's factory.mjs).
--
-- A factory is a definition from a repo's `.sochen/factory.yaml`. Work
-- comes in as items: an issue, an error, a ticket, a scheduled job, or
-- something a person typed. Each item is claimed once, by its source and
-- ref, so a restart, a second poll or a crash halfway never claims it
-- twice, and an item a person dismissed is never started again.
--
-- What a factory did is judged from what happened afterwards, not from
-- what its agents said: measurements per item (`factory_measures`) come
-- from the orchestrator's own records, the repo's git history and, when
-- connected, the person's Sentry and PostHog. Per day (`factory_days`)
-- they are rolled up from those.

CREATE TABLE factories (
  id INTEGER PRIMARY KEY,
  repo TEXT NOT NULL,
  name TEXT NOT NULL,
  -- sha256 of the normalised definition, as for workflows
  digest TEXT NOT NULL,
  definition TEXT NOT NULL CHECK (json_valid(definition)),
  source TEXT,
  -- paused by the person, or by the factory's own stop rule
  paused_at TEXT,
  paused_by TEXT CHECK (paused_by IS NULL OR paused_by IN ('person', 'stop-rule')),
  paused_reason TEXT,
  -- the stop rule looks only at items finished after this; a resume moves it
  watch_from TEXT,
  -- each intake source's last look: { "<index>": { "at": ..., "error": ... } }
  intake_state TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(intake_state) AND json_type(intake_state) = 'object'),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (repo, name)
);

CREATE TABLE factory_items (
  id INTEGER PRIMARY KEY,
  factory_id INTEGER NOT NULL REFERENCES factories (id) ON DELETE CASCADE,
  -- github, linear, sentry, schedule or manual
  source TEXT NOT NULL CHECK (length(source) > 0),
  ref TEXT NOT NULL CHECK (length(ref) > 0),
  title TEXT NOT NULL,
  url TEXT,
  labels TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(labels) AND json_type(labels) = 'array'),
  -- 1 when the text was written by someone outside the repo (an issue, an
  -- error report): the run's prompt then says to treat it as a report
  untrusted INTEGER NOT NULL DEFAULT 1 CHECK (untrusted IN (0, 1)),
  -- what a person or a schedule wrote; third-party text is fetched at start
  task TEXT,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'merged', 'done', 'failed', 'rejected', 'dismissed', 'skipped', 'unrouted')),
  reason TEXT,
  station TEXT,
  -- the run working on it now, or the last one
  run_id TEXT,
  -- runs started for it so far, and where the current round of retries began
  tries INTEGER NOT NULL DEFAULT 0,
  round_start INTEGER NOT NULL DEFAULT 0,
  claimed_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  merge_sha TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE (factory_id, source, ref)
);
CREATE INDEX factory_items_status ON factory_items (factory_id, status, claimed_at);

-- Every run an item had, in order: its tries.
CREATE TABLE factory_item_runs (
  item_id INTEGER NOT NULL REFERENCES factory_items (id) ON DELETE CASCADE,
  try INTEGER NOT NULL CHECK (try > 0),
  run_id TEXT NOT NULL,
  station TEXT NOT NULL,
  started_at TEXT NOT NULL,
  PRIMARY KEY (item_id, try)
);
CREATE INDEX factory_item_runs_run ON factory_item_runs (run_id);

-- One value per item per measurement. `value` is null when it was looked
-- at and there is nothing to say (no gate ran, the merge is not released
-- yet); a row that is not there was never measured. `final` rows are not
-- looked at again.
CREATE TABLE factory_measures (
  item_id INTEGER NOT NULL REFERENCES factory_items (id) ON DELETE CASCADE,
  metric TEXT NOT NULL,
  value REAL,
  detail TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail)),
  final INTEGER NOT NULL DEFAULT 0 CHECK (final IN (0, 1)),
  measured_at TEXT NOT NULL,
  PRIMARY KEY (item_id, metric)
);

-- Per factory per local day, rolled up from the items that finished that
-- day. `n` is how many items a value comes from; no row, no data.
CREATE TABLE factory_days (
  factory_id INTEGER NOT NULL REFERENCES factories (id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  metric TEXT NOT NULL,
  value REAL,
  n INTEGER NOT NULL CHECK (n >= 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (factory_id, day, metric)
);
