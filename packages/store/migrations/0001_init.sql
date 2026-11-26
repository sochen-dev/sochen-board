-- The first schema: an append-only event log, and the tables derived from it.
--
-- `events` is the source of truth. Every other table here is a projection
-- that the triggers at the bottom keep up to date as events are appended,
-- so the tasks, projects and "needs you" lists can always be explained by
-- rows in `events`.

CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  task_id TEXT,
  kind TEXT NOT NULL CHECK (length(kind) > 0),
  payload TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload) AND json_type(payload) = 'object')
);
CREATE INDEX events_ts ON events (ts);
CREATE INDEX events_task ON events (task_id, id);

-- Append-only: nothing rewrites or removes history.
CREATE TRIGGER events_no_update BEFORE UPDATE ON events
BEGIN
  SELECT RAISE(ABORT, 'events are append-only');
END;
CREATE TRIGGER events_no_delete BEFORE DELETE ON events
BEGIN
  SELECT RAISE(ABORT, 'events are append-only');
END;

-- A project is the folder (usually a repo) a task works on.
CREATE TABLE projects (
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL
);

CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  project_id INTEGER REFERENCES projects (id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  agent TEXT,
  -- open | working | done | merged | discarded | closed
  status TEXT NOT NULL DEFAULT 'open',
  -- the last test verdict Sochen Board read itself: green | red | unknown | NULL
  verdict TEXT,
  last_prompt TEXT,
  last_reply TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX tasks_updated ON tasks (updated_at);
CREATE INDEX tasks_project ON tasks (project_id);

-- What waits on the person, one row per task at most.
--   tier 0: blocked on them (red tests, an error, a held queue, a permission)
--   tier 1: finished, waiting to be read
CREATE TABLE attention (
  task_id TEXT PRIMARY KEY REFERENCES tasks (id) ON DELETE CASCADE,
  tier INTEGER NOT NULL CHECK (tier IN (0, 1)),
  reason TEXT NOT NULL,
  since TEXT NOT NULL
);

-- Highest tier first, then whoever has waited longest.
CREATE VIEW needs_you AS
SELECT t.*, a.tier, a.reason, a.since
FROM attention a
JOIN tasks t ON t.id = a.task_id
ORDER BY a.tier, a.since;

-- Full-text search over task titles, prompts and replies.
CREATE VIRTUAL TABLE search USING fts5 (
  task_id UNINDEXED,
  field UNINDEXED,
  body,
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TRIGGER tasks_title_indexed AFTER INSERT ON tasks
BEGIN
  INSERT INTO search (task_id, field, body) VALUES (new.id, 'title', new.title);
END;
CREATE TRIGGER tasks_title_reindexed AFTER UPDATE OF title ON tasks
WHEN old.title IS NOT new.title
BEGIN
  DELETE FROM search WHERE task_id = old.id AND field = 'title';
  INSERT INTO search (task_id, field, body) VALUES (new.id, 'title', new.title);
END;

-- ── Projections ─────────────────────────────────────────────────────────
-- Payload fields the triggers read, all optional:
--   name | title  the task's name
--   agent         the agent's label
--   project       the folder the task works on
--   prompt        a prompt sent to the agent (indexed for search)
--   reply         the agent's reply (indexed for search)
--   verdict       on a "turn": green | red | unknown | null
--   stopReason    on a "turn": "error" counts as needing you
--   reason        on "held" and "attention": why

-- One trigger, so its statements run in this order: the project before the
-- task that points at it, the task before any attention row that names it.
CREATE TRIGGER events_project_tasks AFTER INSERT ON events
WHEN new.task_id IS NOT NULL
BEGIN
  INSERT INTO projects (path, first_seen, last_seen)
  SELECT json_extract(new.payload, '$.project'), new.ts, new.ts
  WHERE json_extract(new.payload, '$.project') IS NOT NULL
  ON CONFLICT (path) DO UPDATE SET last_seen = excluded.last_seen;

  INSERT INTO tasks (id, title, agent, created_at, updated_at)
  VALUES (
    new.task_id,
    coalesce(json_extract(new.payload, '$.title'), json_extract(new.payload, '$.name'), new.task_id),
    json_extract(new.payload, '$.agent'),
    new.ts,
    new.ts
  )
  ON CONFLICT (id) DO UPDATE SET
    title = coalesce(json_extract(new.payload, '$.title'), json_extract(new.payload, '$.name'), tasks.title),
    agent = coalesce(excluded.agent, tasks.agent),
    updated_at = excluded.updated_at;

  UPDATE tasks
  SET
    project_id = coalesce(
      (SELECT id FROM projects WHERE path = json_extract(new.payload, '$.project')),
      project_id
    ),
    status = CASE new.kind
      WHEN 'started' THEN 'working'
      WHEN 'prompted' THEN 'working'
      WHEN 'queue-sent' THEN 'working'
      WHEN 'turn' THEN 'done'
      WHEN 'merged' THEN 'merged'
      WHEN 'discarded' THEN 'discarded'
      WHEN 'closed' THEN 'closed'
      ELSE status
    END,
    verdict = CASE
      WHEN new.kind = 'turn' THEN json_extract(new.payload, '$.verdict')
      WHEN new.kind IN ('started', 'prompted', 'queue-sent') THEN NULL
      ELSE verdict
    END,
    last_prompt = coalesce(json_extract(new.payload, '$.prompt'), last_prompt),
    last_reply = coalesce(json_extract(new.payload, '$.reply'), last_reply)
  WHERE id = new.task_id;

  INSERT INTO search (task_id, field, body)
  SELECT new.task_id, 'prompt', json_extract(new.payload, '$.prompt')
  WHERE json_extract(new.payload, '$.prompt') IS NOT NULL;

  INSERT INTO search (task_id, field, body)
  SELECT new.task_id, 'reply', json_extract(new.payload, '$.reply')
  WHERE json_extract(new.payload, '$.reply') IS NOT NULL;

  -- Work moved on, or the person dealt with it: nothing waits any more.
  DELETE FROM attention
  WHERE task_id = new.task_id
    AND new.kind IN ('started', 'prompted', 'queue-sent', 'answered', 'merged', 'discarded', 'closed', 'attention-cleared');

  -- The person read a finished turn; anything still blocked on them stays.
  DELETE FROM attention WHERE task_id = new.task_id AND tier = 1 AND new.kind = 'seen';

  INSERT INTO attention (task_id, tier, reason, since)
  SELECT new.task_id, tier, reason, new.ts
  FROM (
    SELECT
      CASE
        WHEN new.kind IN ('held', 'permission', 'attention') THEN 0
        WHEN json_extract(new.payload, '$.stopReason') = 'error' THEN 0
        WHEN json_extract(new.payload, '$.verdict') = 'red' THEN 0
        ELSE 1
      END AS tier,
      CASE
        WHEN new.kind = 'held' THEN 'next prompt held: ' || coalesce(json_extract(new.payload, '$.reason'), 'no reason given')
        WHEN new.kind = 'permission' THEN 'waiting for permission'
        WHEN new.kind = 'attention' THEN coalesce(json_extract(new.payload, '$.reason'), 'needs you')
        WHEN json_extract(new.payload, '$.stopReason') = 'error' THEN 'the turn ended with an error'
        WHEN json_extract(new.payload, '$.verdict') = 'red' THEN 'tests failing, checked by Sochen Board'
        WHEN json_extract(new.payload, '$.verdict') = 'green' THEN 'ready · tests green'
        ELSE 'turn ended'
      END AS reason
  )
  WHERE new.kind IN ('turn', 'held', 'permission', 'attention')
  -- A finished turn replaces whatever was waiting before it. Otherwise a
  -- lower tier never hides a higher one, and a new reason at the same tier
  -- keeps the time the task started waiting.
  ON CONFLICT (task_id) DO UPDATE SET
    tier = excluded.tier,
    reason = excluded.reason,
    since = CASE
      WHEN new.kind = 'turn' OR excluded.tier < attention.tier THEN excluded.since
      ELSE attention.since
    END
  WHERE new.kind = 'turn' OR excluded.tier <= attention.tier;
END;
