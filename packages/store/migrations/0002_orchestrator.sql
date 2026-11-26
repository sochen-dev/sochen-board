-- Workflow runs: the durable state of @sochen/orchestrator.
--
-- A workflow is a versioned definition (a DAG of steps). A run is one
-- execution of one version of it, in its own worktree. Each step of a run
-- is tried by attempts; an attempt carries the step's generation at the
-- time, so a worker from a superseded attempt can never settle the step.
--
-- Every change here is written together with the side effects it implies
-- (`outbox`) and an event in `events`, in one transaction. An effect worker
-- performs the outbox rows under a lease and records a receipt.

CREATE TABLE workflows (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(name) > 0),
  version INTEGER NOT NULL CHECK (version > 0),
  -- sha256 of the normalised definition: loading the same file twice is
  -- one version, an edited file is the next.
  digest TEXT NOT NULL,
  source TEXT,
  definition TEXT NOT NULL CHECK (json_valid(definition)),
  created_at TEXT NOT NULL,
  UNIQUE (name, version),
  UNIQUE (name, digest)
);

CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  workflow_id INTEGER NOT NULL REFERENCES workflows (id),
  repo TEXT NOT NULL,
  inputs TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(inputs)),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'canceled')),
  reason TEXT,
  -- { repo, path, branch, base } once the run's worktree exists
  worktree TEXT CHECK (worktree IS NULL OR json_valid(worktree)),
  -- budgets: wall time from the start, and attempts across all steps
  wall_ms INTEGER NOT NULL CHECK (wall_ms > 0),
  deadline_at TEXT,
  max_attempts INTEGER NOT NULL CHECK (max_attempts > 0),
  attempts_used INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  started_at TEXT,
  updated_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX runs_status ON runs (status, created_at);

CREATE TABLE steps (
  id INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
  -- the definition's step id; a fan-out child is '<fanout>.<n>'
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('agent', 'gate', 'person', 'fanout', 'join', 'merge', 'wait')),
  spec TEXT NOT NULL CHECK (json_valid(spec)),
  -- step names this one waits on
  needs TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(needs) AND json_type(needs) = 'array'),
  parent TEXT,
  ord INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'running', 'waiting', 'succeeded', 'failed', 'canceled')),
  reason TEXT,
  -- the generation of the current attempt; reports from any other are refused
  generation INTEGER NOT NULL DEFAULT 0,
  -- failed or lost attempts so far; at 3 the step stops for good. Never
  -- reset, a restart included.
  strikes INTEGER NOT NULL DEFAULT 0,
  output TEXT CHECK (output IS NULL OR json_valid(output)),
  -- a fan-out child's own worktree
  worktree TEXT CHECK (worktree IS NULL OR json_valid(worktree)),
  wake_at TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE (run_id, name)
);
CREATE INDEX steps_status ON steps (status);

CREATE TABLE attempts (
  id INTEGER PRIMARY KEY,
  step_id INTEGER NOT NULL REFERENCES steps (id) ON DELETE CASCADE,
  run_id TEXT NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
  generation INTEGER NOT NULL CHECK (generation > 0),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'running', 'unknown', 'waiting_person', 'succeeded', 'failed', 'canceled')),
  reason TEXT,
  -- why this attempt exists
  cause TEXT NOT NULL DEFAULT 'start' CHECK (cause IN ('start', 'retry', 'resume', 'fix')),
  -- for a resume: the lost attempt it continues
  resume_of INTEGER REFERENCES attempts (id),
  -- set once, in the transaction that claims a lost attempt's resume
  resume_claimed_at TEXT,
  agent TEXT,
  account TEXT,
  -- the agent's own session or thread id, for resuming its conversation
  session TEXT,
  last_event_at TEXT,
  nudged_at TEXT,
  -- set when the person quit the app while this ran: a stop on purpose,
  -- unlike a crash, so losing it is not a strike against the step
  quit_at TEXT,
  output TEXT CHECK (output IS NULL OR json_valid(output)),
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  UNIQUE (step_id, generation)
);
CREATE INDEX attempts_status ON attempts (status);
CREATE INDEX attempts_run ON attempts (run_id);

-- Side effects to perform after the state change that implied them commits.
CREATE TABLE outbox (
  id INTEGER PRIMARY KEY,
  run_id TEXT REFERENCES runs (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (length(kind) > 0),
  payload TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload)),
  idempotency_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'leased', 'done', 'failed')),
  tries INTEGER NOT NULL DEFAULT 0,
  next_try_at TEXT NOT NULL,
  lease_owner TEXT,
  lease_until TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  done_at TEXT
);
CREATE INDEX outbox_due ON outbox (status, next_try_at);

-- Request ids already done: outbox keys and requests from the app alike.
CREATE TABLE receipts (
  request_id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  result TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(result)),
  created_at TEXT NOT NULL
);

-- Typed messages to a run or to the coordinator, read once each.
CREATE TABLE mailbox (
  id INTEGER PRIMARY KEY,
  run_id TEXT REFERENCES runs (id) ON DELETE CASCADE,
  to_address TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('approve', 'reject', 'answer', 'cancel', 'retry', 'nudge', 'note')),
  body TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(body)),
  request_id TEXT UNIQUE,
  created_at TEXT NOT NULL,
  read_at TEXT
);
CREATE INDEX mailbox_unread ON mailbox (read_at, id);

-- A hidden git ref per agent turn: refs/sochen/checkpoints/<run>/<step>/<n>.
CREATE TABLE checkpoints (
  id INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
  step TEXT NOT NULL,
  attempt_id INTEGER REFERENCES attempts (id),
  seq INTEGER NOT NULL CHECK (seq >= 0),
  label TEXT NOT NULL,
  ref TEXT NOT NULL UNIQUE,
  commit_sha TEXT NOT NULL,
  tree_sha TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (run_id, step, seq)
);

-- Test results by the exact tree they ran on, so a tree is tested once.
CREATE TABLE gate_results (
  tree_sha TEXT NOT NULL,
  suite TEXT NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('green', 'red', 'unknown')),
  reason TEXT,
  command TEXT,
  counts TEXT CHECK (counts IS NULL OR json_valid(counts)),
  output_tail TEXT,
  duration_ms INTEGER,
  run_id TEXT,
  step TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tree_sha, suite)
);
