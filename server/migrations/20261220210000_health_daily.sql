-- Daily readings from a tracker, with Whoop the first. A person connects their own Whoop account, and the server reads
-- their recovery, sleep, strain and workouts each hour into readings on the same marker catalogue lab results use.
--
-- The connection holds tokens, so only the system scope reads it: the sync job, and the routes that connect and
-- disconnect, which check who is asking first. What it brings in is the person's own health, private to them unless
-- they choose otherwise.

CREATE TABLE health_device_connections (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  member_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider IN ('whoop')),
  -- The account at the provider, so one Whoop account never feeds two people.
  external_user_id text NOT NULL CHECK (length(external_user_id) <= 100),
  access_token_sealed text NOT NULL, refresh_token_sealed text NOT NULL,
  token_expires_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'needs_reconnect')),
  -- Who sees what it brings in. The person's own to change; it applies to everything already brought in too.
  visibility item_visibility NOT NULL DEFAULT 'only_me',
  last_synced_at timestamptz,
  -- Set once the whole history has been read; until then each sync reads it all again.
  backfilled_at timestamptz,
  last_error_code text CHECK (length(last_error_code) <= 60),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  UNIQUE (member_id, provider),
  UNIQUE (provider, external_user_id),
  FOREIGN KEY (household_id, member_id) REFERENCES members (household_id, id) ON DELETE CASCADE
);

-- One value of one marker for one day, as a tracker reported it or a person entered it.
CREATE TABLE health_readings (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  member_id uuid NOT NULL,
  biomarker_id uuid NOT NULL,
  -- The day it belongs to where the person was: a night's sleep and the recovery after it go on the day they woke.
  measured_on date NOT NULL,
  measured_at timestamptz,
  value numeric NOT NULL,
  unit text CHECK (length(unit) <= 40),
  source text NOT NULL CHECK (source IN ('whoop', 'manual')),
  -- The provider's own name for the record it came from, so reading it again changes the row and adds none.
  external_id text CHECK (length(external_id) <= 200),
  visibility item_visibility NOT NULL DEFAULT 'person_and_adults',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  -- A manual reading has no external id, and nulls never collide.
  UNIQUE (member_id, source, external_id, biomarker_id),
  CHECK (source = 'manual' OR external_id IS NOT NULL),
  FOREIGN KEY (household_id, member_id) REFERENCES members (household_id, id),
  FOREIGN KEY (household_id, biomarker_id) REFERENCES health_biomarkers (household_id, id)
);
CREATE INDEX health_readings_trend ON health_readings (member_id, biomarker_id, measured_on);
CREATE INDEX health_readings_biomarker ON health_readings (biomarker_id);

-- A workout is an event, not a daily number: one row each, with its effort and time in each heart-rate zone.
CREATE TABLE health_workouts (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  member_id uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('whoop')),
  external_id text NOT NULL CHECK (length(external_id) <= 200),
  sport text NOT NULL CHECK (length(sport) BETWEEN 1 AND 100),
  measured_on date NOT NULL,
  started_at timestamptz NOT NULL, ended_at timestamptz NOT NULL,
  strain numeric CHECK (strain BETWEEN 0 AND 21),
  energy_kcal numeric CHECK (energy_kcal >= 0),
  average_heart_rate smallint CHECK (average_heart_rate BETWEEN 0 AND 300),
  max_heart_rate smallint CHECK (max_heart_rate BETWEEN 0 AND 300),
  distance_m numeric CHECK (distance_m >= 0),
  altitude_gain_m numeric,
  -- Seconds in zones 0 to 5.
  zone_seconds integer[] CHECK (zone_seconds IS NULL OR cardinality(zone_seconds) = 6),
  percent_recorded numeric CHECK (percent_recorded BETWEEN 0 AND 100),
  visibility item_visibility NOT NULL DEFAULT 'person_and_adults',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  UNIQUE (member_id, source, external_id),
  CHECK (ended_at >= started_at),
  FOREIGN KEY (household_id, member_id) REFERENCES members (household_id, id)
);
CREATE INDEX health_workouts_member ON health_workouts (member_id, started_at);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['health_device_connections', 'health_readings', 'health_workouts'] LOOP
    EXECUTE format('CREATE TRIGGER touch BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION touch_updated_at()', t);
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY system_jobs ON %I USING (is_system() AND household_id = current_household_id()) WITH CHECK (is_system() AND household_id = current_household_id())', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['health_readings', 'health_workouts'] LOOP
    EXECUTE format('CREATE POLICY read ON %I FOR SELECT USING (in_household(household_id) AND can_see_health(member_id, visibility))', t);
    EXECUTE format('CREATE POLICY write ON %I USING (in_household(household_id) AND can_change_health(member_id, visibility))', t);
  END LOOP;
END $$;
