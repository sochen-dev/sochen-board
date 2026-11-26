-- The desktop window's own state, derived from events like everything else.
--
-- These events carry no task_id, so they never touch the task list or its
-- "updated" time; the task an event concerns, if any, is `payload.task`.
--
--   ui                  { task, state }  where the person was in a task:
--                       the tab, scroll, diff position and unsent comments
--   passkey-registered  { credentialId, publicKey, alg, signCount, user }
--                       a local credential for confirming risky actions;
--                       only its public key (SPKI DER, base64url) is kept
--   passkey-used        { credentialId, signCount }
--   notified            { key }  an item the OS was told about, so the same
--                       item never interrupts twice, across restarts too

CREATE TABLE task_ui (
  task_id TEXT PRIMARY KEY,
  state TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(state) AND json_type(state) = 'object'),
  visited_at TEXT NOT NULL
);
CREATE INDEX task_ui_visited ON task_ui (visited_at);

CREATE TABLE passkeys (
  credential_id TEXT PRIMARY KEY,
  public_key TEXT NOT NULL,
  alg INTEGER NOT NULL,
  sign_count INTEGER NOT NULL DEFAULT 0 CHECK (sign_count >= 0),
  user_name TEXT,
  created_at TEXT NOT NULL,
  used_at TEXT
);

CREATE TABLE notified (
  key TEXT PRIMARY KEY,
  at TEXT NOT NULL
);

CREATE TRIGGER events_desktop AFTER INSERT ON events
WHEN new.task_id IS NULL AND new.kind IN ('ui', 'passkey-registered', 'passkey-used', 'notified')
BEGIN
  INSERT INTO task_ui (task_id, state, visited_at)
  SELECT
    json_extract(new.payload, '$.task'),
    CASE WHEN json_type(new.payload, '$.state') = 'object' THEN json_extract(new.payload, '$.state') ELSE '{}' END,
    new.ts
  WHERE new.kind = 'ui' AND json_extract(new.payload, '$.task') IS NOT NULL
  ON CONFLICT (task_id) DO UPDATE SET state = excluded.state, visited_at = excluded.visited_at;

  INSERT INTO passkeys (credential_id, public_key, alg, sign_count, user_name, created_at)
  SELECT
    json_extract(new.payload, '$.credentialId'),
    json_extract(new.payload, '$.publicKey'),
    json_extract(new.payload, '$.alg'),
    coalesce(json_extract(new.payload, '$.signCount'), 0),
    json_extract(new.payload, '$.user'),
    new.ts
  WHERE new.kind = 'passkey-registered'
    AND json_extract(new.payload, '$.credentialId') IS NOT NULL
    AND json_extract(new.payload, '$.publicKey') IS NOT NULL
    AND json_extract(new.payload, '$.alg') IS NOT NULL
  ON CONFLICT (credential_id) DO NOTHING;

  UPDATE passkeys
  SET sign_count = max(sign_count, coalesce(json_extract(new.payload, '$.signCount'), 0)), used_at = new.ts
  WHERE new.kind = 'passkey-used' AND credential_id = json_extract(new.payload, '$.credentialId');

  INSERT INTO notified (key, at)
  SELECT json_extract(new.payload, '$.key'), new.ts
  WHERE new.kind = 'notified' AND json_extract(new.payload, '$.key') IS NOT NULL
  ON CONFLICT (key) DO NOTHING;
END;
