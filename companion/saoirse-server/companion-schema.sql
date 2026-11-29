BEGIN;

CREATE TABLE IF NOT EXISTS companion_profiles (
  id text PRIMARY KEY,
  saved_at bigint NOT NULL,
  data jsonb NOT NULL
);

CREATE TABLE IF NOT EXISTS companion_settings (
  slot boolean PRIMARY KEY DEFAULT true CHECK (slot),
  last_seen bigint,
  active_profile text REFERENCES companion_profiles(id),
  recording boolean NOT NULL DEFAULT false
);
ALTER TABLE companion_settings ADD COLUMN IF NOT EXISTS control_readings jsonb;
INSERT INTO companion_settings (slot) VALUES (true) ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS companion_turns (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  session text NOT NULL,
  at bigint NOT NULL,
  user_text text NOT NULL,
  reply text NOT NULL
);

CREATE TABLE IF NOT EXISTS companion_command (
  slot boolean PRIMARY KEY DEFAULT true CHECK (slot),
  id text NOT NULL,
  payload jsonb NOT NULL,
  state text NOT NULL CHECK (state IN ('queued', 'sent', 'ok', 'error')),
  recipient text,
  result text,
  expires_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS companion_notification_devices (
  installation_id text PRIMARY KEY,
  token text NOT NULL,
  environment text NOT NULL CHECK (environment IN ('sandbox', 'production')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (environment, token)
);

CREATE TABLE IF NOT EXISTS companion_bus_watch (
  slot boolean PRIMARY KEY DEFAULT true CHECK (slot),
  id uuid NOT NULL,
  stop_letter text NOT NULL CHECK (stop_letter IN ('C', 'J')),
  line text,
  lead_minutes integer NOT NULL CHECK (lead_minutes BETWEEN 1 AND 15),
  created_at bigint NOT NULL,
  expires_at bigint NOT NULL CHECK (expires_at > created_at),
  state text NOT NULL CHECK (state IN ('active', 'sending', 'notified', 'cancelled', 'failed')),
  claimed_at bigint,
  arrival jsonb
);

CREATE TABLE IF NOT EXISTS companion_leave_plan (
  slot boolean PRIMARY KEY DEFAULT true CHECK (slot),
  id uuid NOT NULL,
  title text NOT NULL,
  origin text NOT NULL,
  destination text NOT NULL,
  appointment_at bigint NOT NULL,
  leave_at bigint NOT NULL CHECK (leave_at < appointment_at),
  arrival_at bigint NOT NULL,
  created_at bigint NOT NULL,
  state text NOT NULL CHECK (state IN ('scheduled', 'sending', 'reminded', 'cancelled', 'failed')),
  route jsonb NOT NULL,
  reviewed boolean NOT NULL,
  claimed_at bigint
);

COMMIT;
