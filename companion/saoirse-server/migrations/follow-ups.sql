BEGIN;

ALTER TABLE companion_reminders
  ADD COLUMN IF NOT EXISTS follow_up boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS completed_at bigint;

CREATE INDEX IF NOT EXISTS companion_reminders_follow_ups
  ON companion_reminders (owner, due_at ASC, id) WHERE follow_up;

COMMIT;
