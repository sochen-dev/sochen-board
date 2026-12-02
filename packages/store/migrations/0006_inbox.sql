-- The inbox: messages between the person, their agents and teammates,
-- derived from events like everything else.
--
-- These events carry no task_id, so they never touch the task list or its
-- "updated" time.
--
--   inbox-message  { message }  one message as it was sent or received:
--                  { id, thread, at, from, to, text, state, reason, ... }
--   inbox-state    { id, state, reason }  where it is now: held (waiting
--                  for the person's OK), queued (for the task's next
--                  turn), delivered, dropped, refused, sent, failed
--   inbox-read     { thread }  the person read a thread
--   inbox-auto     { task, on }  deliver messages from the person's own
--                  agents to this task without asking first

CREATE TABLE inbox_messages (
  id TEXT PRIMARY KEY,
  thread TEXT NOT NULL,
  at TEXT NOT NULL,
  message TEXT NOT NULL CHECK (json_valid(message) AND json_type(message) = 'object'),
  state TEXT NOT NULL,
  reason TEXT,
  read INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE INDEX inbox_messages_thread ON inbox_messages (thread, at);
CREATE INDEX inbox_messages_at ON inbox_messages (at);

CREATE TABLE inbox_auto (
  task_id TEXT PRIMARY KEY,
  auto INTEGER NOT NULL
);

CREATE TRIGGER events_inbox AFTER INSERT ON events
WHEN new.task_id IS NULL AND new.kind IN ('inbox-message', 'inbox-state', 'inbox-read', 'inbox-auto')
BEGIN
  INSERT INTO inbox_messages (id, thread, at, message, state, reason, read, updated_at)
  SELECT
    json_extract(new.payload, '$.message.id'),
    json_extract(new.payload, '$.message.thread'),
    coalesce(json_extract(new.payload, '$.message.at'), new.ts),
    json_extract(new.payload, '$.message'),
    coalesce(json_extract(new.payload, '$.message.state'), 'new'),
    json_extract(new.payload, '$.message.reason'),
    CASE WHEN json_extract(new.payload, '$.message.read') THEN 1 ELSE 0 END,
    new.ts
  WHERE new.kind = 'inbox-message'
    AND json_type(new.payload, '$.message') = 'object'
    AND json_extract(new.payload, '$.message.id') IS NOT NULL
    AND json_extract(new.payload, '$.message.thread') IS NOT NULL
  ON CONFLICT (id) DO NOTHING;

  UPDATE inbox_messages
  SET state = json_extract(new.payload, '$.state'), reason = json_extract(new.payload, '$.reason'), updated_at = new.ts
  WHERE new.kind = 'inbox-state' AND id = json_extract(new.payload, '$.id') AND json_extract(new.payload, '$.state') IS NOT NULL;

  UPDATE inbox_messages SET read = 1
  WHERE new.kind = 'inbox-read' AND thread = json_extract(new.payload, '$.thread') AND read = 0;

  INSERT INTO inbox_auto (task_id, auto)
  SELECT json_extract(new.payload, '$.task'), CASE WHEN json_extract(new.payload, '$.on') THEN 1 ELSE 0 END
  WHERE new.kind = 'inbox-auto' AND json_extract(new.payload, '$.task') IS NOT NULL
  ON CONFLICT (task_id) DO UPDATE SET auto = excluded.auto;
END;
