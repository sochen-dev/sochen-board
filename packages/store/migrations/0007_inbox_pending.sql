-- The inbox's messages that still wait on someone (held for the person's
-- OK, queued for a task's next turn, an agent's question, or on their way
-- to a teammate) are read whole, however many newer messages there are:
-- a flood of later ones must never push them out of view.

CREATE INDEX inbox_messages_state ON inbox_messages (state);
