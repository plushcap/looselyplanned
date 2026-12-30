-- Workouts from more than one place. Hevy, a lifting log, joins Whoop: a person connects their own account with the key
-- Hevy gives them, and the server reads their workouts with every exercise and set.
--
-- Each source keeps rows of its own, and a read of one never writes over another's. What two of them recorded of one
-- session is put together when it is read (sessionsOf, in shared), so a change in either place, or a delete, shows by
-- itself.

ALTER TABLE health_device_connections
  DROP CONSTRAINT health_device_connections_provider_check,
  ADD CONSTRAINT health_device_connections_provider_check CHECK (provider IN ('whoop', 'hevy')),
  -- Hevy's key is the whole of its access: it doesn't run out, and there is nothing to renew it with.
  ALTER COLUMN refresh_token_sealed DROP NOT NULL,
  ALTER COLUMN token_expires_at DROP NOT NULL,
  ADD CONSTRAINT health_device_connections_tokens
    CHECK (provider = 'hevy' OR (refresh_token_sealed IS NOT NULL AND token_expires_at IS NOT NULL));

ALTER TABLE health_workouts
  DROP CONSTRAINT health_workouts_source_check,
  ADD CONSTRAINT health_workouts_source_check CHECK (source IN ('whoop', 'hevy')),
  -- What the person called it, and wrote about it, where the source has that.
  ADD COLUMN title text CHECK (length(title) BETWEEN 1 AND 200),
  ADD COLUMN notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 10000),
  -- The unit the person lifts in. Weights are kept in kilograms, as Hevy sends them.
  ADD COLUMN weight_unit text CHECK (weight_unit IN ('lb', 'kg'));

-- The exercises a person has done, as their source names them. A person's own, since they can make some up.
CREATE TABLE health_exercises (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  member_id uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('hevy')),
  external_id text NOT NULL CHECK (length(external_id) <= 200),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  -- What a set of it is measured in, in the source's words: weight_reps, bodyweight_reps, duration.
  measure text NOT NULL CHECK (length(measure) <= 60),
  muscle text CHECK (length(muscle) <= 60),
  other_muscles text[] NOT NULL DEFAULT '{}' CHECK (cardinality(other_muscles) <= 30),
  equipment text CHECK (length(equipment) <= 60),
  visibility item_visibility NOT NULL DEFAULT 'person_and_adults',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  UNIQUE (member_id, source, external_id),
  FOREIGN KEY (household_id, member_id) REFERENCES members (household_id, id)
);

-- One exercise in one workout, with its sets in the order done. The sets are only ever read and replaced together.
CREATE TABLE health_workout_exercises (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  member_id uuid NOT NULL,
  workout_id uuid NOT NULL,
  exercise_id uuid NOT NULL,
  position smallint NOT NULL,
  -- Exercises done in turns share a number.
  superset smallint,
  notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 10000),
  sets jsonb NOT NULL CHECK (jsonb_typeof(sets) = 'array' AND jsonb_array_length(sets) <= 200),
  visibility item_visibility NOT NULL DEFAULT 'person_and_adults',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  UNIQUE (workout_id, position),
  FOREIGN KEY (household_id, member_id) REFERENCES members (household_id, id),
  FOREIGN KEY (household_id, workout_id) REFERENCES health_workouts (household_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, exercise_id) REFERENCES health_exercises (household_id, id)
);
CREATE INDEX health_workout_exercises_member ON health_workout_exercises (member_id);
CREATE INDEX health_workout_exercises_exercise ON health_workout_exercises (exercise_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['health_exercises', 'health_workout_exercises'] LOOP
    EXECUTE format('CREATE TRIGGER touch BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION touch_updated_at()', t);
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY system_jobs ON %I USING (is_system() AND household_id = current_household_id()) WITH CHECK (is_system() AND household_id = current_household_id())', t);
    EXECUTE format('CREATE POLICY read ON %I FOR SELECT USING (in_household(household_id) AND can_see_health(member_id, visibility))', t);
    EXECUTE format('CREATE POLICY write ON %I USING (in_household(household_id) AND can_change_health(member_id, visibility))', t);
  END LOOP;
END $$;
