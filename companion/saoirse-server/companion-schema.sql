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

CREATE TABLE IF NOT EXISTS companion_notes (
  owner text NOT NULL,
  id uuid NOT NULL,
  text text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 500),
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  PRIMARY KEY (owner, id)
);

CREATE TABLE IF NOT EXISTS companion_reminders (
  owner text NOT NULL,
  id uuid NOT NULL,
  text text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 500),
  created_at bigint NOT NULL,
  due_at bigint NOT NULL CHECK (due_at > created_at),
  state text NOT NULL CHECK (state IN ('scheduled','sending','reminded','completed','cancelled','failed')),
  claimed_at bigint,
  PRIMARY KEY (owner, id)
);

CREATE TABLE IF NOT EXISTS companion_room_samples (
  id text PRIMARY KEY,
  at bigint NOT NULL,
  temperature_c double precision CHECK (temperature_c BETWEEN -50 AND 125),
  humidity_percent double precision CHECK (humidity_percent BETWEEN 0 AND 100),
  pressure_hpa double precision CHECK (pressure_hpa BETWEEN 300 AND 1200),
  CHECK (temperature_c IS NOT NULL OR humidity_percent IS NOT NULL OR pressure_hpa IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS companion_room_samples_recent ON companion_room_samples (at DESC, id DESC);

CREATE TABLE IF NOT EXISTS companion_room_rule (
  slot boolean PRIMARY KEY DEFAULT true CHECK (slot),
  id uuid NOT NULL,
  direction text NOT NULL CHECK (direction IN ('below','above')),
  threshold_c double precision NOT NULL CHECK (threshold_c BETWEEN -30 AND 60),
  duration_minutes integer NOT NULL CHECK (duration_minutes BETWEEN 1 AND 120),
  state text NOT NULL CHECK (state IN ('watching','sending','notified','cancelled','failed')),
  created_at bigint NOT NULL,
  since bigint,
  last_at bigint,
  claimed_at bigint
);

CREATE TABLE IF NOT EXISTS companion_home_bridge (
  slot boolean PRIMARY KEY DEFAULT true CHECK (slot),
  id uuid NOT NULL,
  command jsonb NOT NULL,
  state text NOT NULL CHECK (state IN ('queued','claimed','done','consumed')),
  result jsonb,
  expires_at timestamptz NOT NULL
);

COMMIT;
