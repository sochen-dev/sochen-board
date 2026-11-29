-- A task's title in the search index, found by its rowid.
--
-- task_id and field are UNINDEXED columns of the FTS5 table, so the old
-- rename trigger's `DELETE FROM search WHERE task_id = ? AND field =
-- 'title'` read every row of the index: a task renamed with each event
-- appended at a few hundred a second, slower as history grew. Each
-- task's title row is now kept by its rowid here, and a rename deletes
-- that one row.

CREATE TABLE search_titles (
  task_id TEXT PRIMARY KEY,
  search_rowid INTEGER NOT NULL
);

-- The title rows already indexed (one per task; the newest if a crash left two).
INSERT INTO search_titles (task_id, search_rowid)
SELECT task_id, max(rowid) FROM search WHERE field = 'title' GROUP BY task_id;
DELETE FROM search
WHERE field = 'title' AND rowid NOT IN (SELECT search_rowid FROM search_titles);

DROP TRIGGER tasks_title_indexed;
DROP TRIGGER tasks_title_reindexed;

CREATE TRIGGER tasks_title_indexed AFTER INSERT ON tasks
BEGIN
  INSERT INTO search (task_id, field, body) VALUES (new.id, 'title', new.title);
  INSERT INTO search_titles (task_id, search_rowid) VALUES (new.id, last_insert_rowid())
  ON CONFLICT (task_id) DO UPDATE SET search_rowid = excluded.search_rowid;
END;

CREATE TRIGGER tasks_title_reindexed AFTER UPDATE OF title ON tasks
WHEN old.title IS NOT new.title
BEGIN
  DELETE FROM search WHERE rowid = (SELECT search_rowid FROM search_titles WHERE task_id = old.id);
  INSERT INTO search (task_id, field, body) VALUES (new.id, 'title', new.title);
  INSERT INTO search_titles (task_id, search_rowid) VALUES (new.id, last_insert_rowid())
  ON CONFLICT (task_id) DO UPDATE SET search_rowid = excluded.search_rowid;
END;
