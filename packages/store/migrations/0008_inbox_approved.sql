-- Who let a held message through. The person's Deliver is recorded on the
-- inbox-state event that queues the message ({ id, state: "queued", by:
-- "person", name }); `approved_by` keeps the `by`, so delivery can tell a
-- teammate's message the person chose to deliver (it then counts as the
-- person driving the agent) from one that was never theirs to send.

ALTER TABLE inbox_messages ADD COLUMN approved_by TEXT;

CREATE TRIGGER events_inbox_approved AFTER INSERT ON events
WHEN new.task_id IS NULL AND new.kind = 'inbox-state' AND json_extract(new.payload, '$.by') IS NOT NULL
BEGIN
  UPDATE inbox_messages SET approved_by = json_extract(new.payload, '$.by')
  WHERE id = json_extract(new.payload, '$.id');
END;
