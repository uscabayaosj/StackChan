BEGIN;

CREATE TABLE IF NOT EXISTS companion_room_hourly (
  at bigint PRIMARY KEY,
  sample_count integer NOT NULL CHECK (sample_count > 0),
  temperature_sum double precision NOT NULL,
  temperature_count integer NOT NULL,
  humidity_sum double precision NOT NULL,
  humidity_count integer NOT NULL,
  pressure_sum double precision NOT NULL,
  pressure_count integer NOT NULL
);

-- Prevent a reading between the backfill and trigger install from being missed.
LOCK TABLE companion_room_samples IN SHARE ROW EXCLUSIVE MODE;

INSERT INTO companion_room_hourly
  (at, sample_count, temperature_sum, temperature_count, humidity_sum, humidity_count, pressure_sum, pressure_count)
SELECT at / 3600000 * 3600000, count(*), coalesce(sum(temperature_c), 0), count(temperature_c),
  coalesce(sum(humidity_percent), 0), count(humidity_percent), coalesce(sum(pressure_hpa), 0), count(pressure_hpa)
FROM companion_room_samples GROUP BY 1
ON CONFLICT (at) DO NOTHING;

CREATE OR REPLACE FUNCTION collect_companion_room_hourly() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO companion_room_hourly
    (at, sample_count, temperature_sum, temperature_count, humidity_sum, humidity_count, pressure_sum, pressure_count)
  VALUES
    (NEW.at / 3600000 * 3600000, 1, coalesce(NEW.temperature_c, 0), (NEW.temperature_c IS NOT NULL)::integer,
      coalesce(NEW.humidity_percent, 0), (NEW.humidity_percent IS NOT NULL)::integer,
      coalesce(NEW.pressure_hpa, 0), (NEW.pressure_hpa IS NOT NULL)::integer)
  ON CONFLICT (at) DO UPDATE SET
    sample_count = companion_room_hourly.sample_count + EXCLUDED.sample_count,
    temperature_sum = companion_room_hourly.temperature_sum + EXCLUDED.temperature_sum,
    temperature_count = companion_room_hourly.temperature_count + EXCLUDED.temperature_count,
    humidity_sum = companion_room_hourly.humidity_sum + EXCLUDED.humidity_sum,
    humidity_count = companion_room_hourly.humidity_count + EXCLUDED.humidity_count,
    pressure_sum = companion_room_hourly.pressure_sum + EXCLUDED.pressure_sum,
    pressure_count = companion_room_hourly.pressure_count + EXCLUDED.pressure_count;

  DELETE FROM companion_room_hourly WHERE at < NEW.at - 2592000000;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER collect_companion_room_hourly AFTER INSERT ON companion_room_samples
  FOR EACH ROW EXECUTE FUNCTION collect_companion_room_hourly();

COMMIT;
