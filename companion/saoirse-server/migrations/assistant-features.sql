BEGIN;
CREATE TABLE IF NOT EXISTS companion_voice_shortcuts (
  owner text NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 2 AND 50),
  name_key text NOT NULL CHECK (char_length(name_key) BETWEEN 2 AND 50),
  action jsonb NOT NULL,
  PRIMARY KEY (owner, id),
  UNIQUE (owner, name_key)
);
CREATE TABLE IF NOT EXISTS companion_morning_brief (
  owner text PRIMARY KEY,
  generated_at bigint NOT NULL,
  origin text,
  brief jsonb NOT NULL
);
COMMIT;
