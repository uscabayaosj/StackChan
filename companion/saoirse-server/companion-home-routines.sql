BEGIN;

CREATE TABLE IF NOT EXISTS companion_home_routines (
  owner text NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
  name_key text NOT NULL,
  steps jsonb NOT NULL CHECK (jsonb_typeof(steps) = 'array' AND jsonb_array_length(steps) BETWEEN 1 AND 8),
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  PRIMARY KEY (owner, id),
  UNIQUE (owner, name_key)
);

CREATE TABLE IF NOT EXISTS companion_home_activity (
  owner text NOT NULL,
  id uuid NOT NULL,
  at bigint NOT NULL,
  source text NOT NULL CHECK (source IN ('voice','routine','app')),
  action text NOT NULL CHECK (action IN ('device control','routine run')),
  outcomes jsonb NOT NULL CHECK (jsonb_typeof(outcomes) = 'array' AND jsonb_array_length(outcomes) BETWEEN 1 AND 16),
  PRIMARY KEY (owner, id)
);
CREATE INDEX IF NOT EXISTS companion_home_activity_recent ON companion_home_activity (owner, at DESC, id DESC);

COMMIT;
