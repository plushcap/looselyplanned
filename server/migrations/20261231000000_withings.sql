-- Withings joins Whoop and Hevy: a person connects their own account, and the server reads what their scale measured.

ALTER TABLE health_device_connections
  DROP CONSTRAINT health_device_connections_provider_check,
  ADD CONSTRAINT health_device_connections_provider_check CHECK (provider IN ('whoop', 'hevy', 'withings'));

ALTER TABLE health_readings
  DROP CONSTRAINT health_readings_source_check,
  ADD CONSTRAINT health_readings_source_check CHECK (source IN ('whoop', 'withings', 'manual')),
  -- What measured it, as the provider names it: two scales don't agree, so a chart shows where one took over.
  ADD COLUMN device text CHECK (length(device) BETWEEN 1 AND 100),
  -- The connection that brought it in, while there is one: a read deletes what its own account no longer has, and never
  -- what another account of the same person brought in before it.
  ADD COLUMN connection_id uuid,
  ADD FOREIGN KEY (household_id, connection_id) REFERENCES health_device_connections (household_id, id)
    ON DELETE SET NULL (connection_id);

-- What Withings measured is for people: no agent sees or changes it, whoever it works for and whatever it was given.
-- Restrictive, so it narrows every other policy here, and one added later too.
CREATE POLICY withings_people_only ON health_readings AS RESTRICTIVE USING (source <> 'withings' OR is_person());
