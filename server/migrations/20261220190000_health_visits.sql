-- Health visits and the care team. A family is organised around appointments, so a visit is where a day's records
-- meet: the draw taken there, prescriptions written, the eye exam, the questions asked and the answers given, and the
-- summary the office printed. A planned visit is on the calendar; a done one keeps what came of it.

CREATE TABLE health_visits (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  member_id uuid NOT NULL,
  visit_on date NOT NULL,
  -- The local time of the appointment, with no zone, as an itinerary item keeps one.
  visit_time time,
  kind text NOT NULL DEFAULT 'checkup' CHECK (kind IN ('checkup', 'sick', 'specialist', 'dental', 'eye', 'urgent_care',
    'emergency', 'telehealth', 'procedure', 'vaccination', 'therapy', 'other')),
  status text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'done', 'cancelled', 'missed')),
  provider_id uuid,
  reason text CHECK (length(reason) <= 500),
  summary text NOT NULL DEFAULT '' CHECK (length(summary) <= 20000),
  follow_up_on date,
  -- The task to book the follow-up, made when a follow-up day is set. Private to its maker and the person it is for.
  task_id uuid,
  visibility item_visibility NOT NULL DEFAULT 'person_and_adults',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid DEFAULT current_member_id(), deleted_at timestamptz,
  UNIQUE (household_id, id),
  UNIQUE (household_id, member_id, id),
  CHECK (follow_up_on IS NULL OR follow_up_on >= visit_on),
  FOREIGN KEY (household_id, member_id) REFERENCES members (household_id, id),
  FOREIGN KEY (household_id, provider_id) REFERENCES health_providers (household_id, id) ON DELETE SET NULL (provider_id),
  FOREIGN KEY (household_id, task_id) REFERENCES tasks (household_id, id) ON DELETE SET NULL (task_id)
);
CREATE INDEX health_visits_member ON health_visits (member_id, visit_on) WHERE deleted_at IS NULL;
CREATE INDEX health_visits_planned ON health_visits (household_id, visit_on) WHERE status = 'planned' AND deleted_at IS NULL;
CREATE INDEX health_visits_provider ON health_visits (provider_id) WHERE provider_id IS NOT NULL;
CREATE INDEX health_visits_task ON health_visits (task_id) WHERE task_id IS NOT NULL;

-- Who looks after a person: their doctor, dentist, eye doctor and the rest. One row a provider a person.
CREATE TABLE health_care_team (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  member_id uuid NOT NULL,
  provider_id uuid NOT NULL,
  role text NOT NULL DEFAULT 'other' CHECK (role IN ('primary_care', 'dentist', 'eye_care', 'specialist', 'therapist',
    'pharmacy', 'other')),
  is_primary boolean NOT NULL DEFAULT false,
  started_on date, ended_on date,
  notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 10000),
  visibility item_visibility NOT NULL DEFAULT 'person_and_adults',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid DEFAULT current_member_id(),
  UNIQUE (household_id, id),
  UNIQUE (household_id, member_id, provider_id),
  CHECK (ended_on IS NULL OR started_on IS NULL OR ended_on >= started_on),
  FOREIGN KEY (household_id, member_id) REFERENCES members (household_id, id),
  FOREIGN KEY (household_id, provider_id) REFERENCES health_providers (household_id, id) ON DELETE CASCADE
);
CREATE INDEX health_care_team_provider ON health_care_team (provider_id);

-- What happened at a visit: a draw taken, a course prescribed, an eye exam. Only the same person's visit.
ALTER TABLE health_tests ADD COLUMN visit_id uuid,
  ADD FOREIGN KEY (household_id, member_id, visit_id) REFERENCES health_visits (household_id, member_id, id) ON DELETE SET NULL (visit_id);
ALTER TABLE health_medication_courses ADD COLUMN visit_id uuid,
  ADD FOREIGN KEY (household_id, member_id, visit_id) REFERENCES health_visits (household_id, member_id, id) ON DELETE SET NULL (visit_id);
ALTER TABLE health_vision_prescriptions ADD COLUMN visit_id uuid,
  ADD FOREIGN KEY (household_id, member_id, visit_id) REFERENCES health_visits (household_id, member_id, id) ON DELETE SET NULL (visit_id);
CREATE INDEX health_tests_visit ON health_tests (visit_id) WHERE visit_id IS NOT NULL;
CREATE INDEX health_medication_courses_visit ON health_medication_courses (visit_id) WHERE visit_id IS NOT NULL;
CREATE INDEX health_vision_prescriptions_visit ON health_vision_prescriptions (visit_id) WHERE visit_id IS NOT NULL;

-- A note or a file may be about a visit, as about any one record: the answer the doctor gave, the summary printed.
ALTER TABLE health_notes ADD COLUMN visit_id uuid,
  ADD FOREIGN KEY (household_id, member_id, visit_id) REFERENCES health_visits (household_id, member_id, id) ON DELETE SET NULL (visit_id);
ALTER TABLE health_documents ADD COLUMN visit_id uuid,
  ADD FOREIGN KEY (household_id, member_id, visit_id) REFERENCES health_visits (household_id, member_id, id) ON DELETE SET NULL (visit_id);
CREATE INDEX health_notes_visit ON health_notes (visit_id) WHERE visit_id IS NOT NULL;
CREATE INDEX health_documents_visit ON health_documents (visit_id) WHERE visit_id IS NOT NULL;
-- The one-record checks gain the visit: the old ones go, by what they say, since they were made without names.
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT conrelid::regclass AS tbl, conname FROM pg_constraint
    WHERE conrelid IN ('health_notes'::regclass, 'health_documents'::regclass) AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%num_nonnulls%' LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.tbl, r.conname);
  END LOOP;
END $$;
ALTER TABLE health_notes ADD CONSTRAINT health_notes_one_record CHECK (num_nonnulls(biomarker_id, test_id, result_id,
  medication_id, medication_course_id, vision_prescription_id, provider_id, visit_id) <= 1);
ALTER TABLE health_documents ADD CONSTRAINT health_documents_one_record CHECK (num_nonnulls(test_id, vision_prescription_id,
  medication_course_id, visit_id) <= 1);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['health_visits', 'health_care_team'] LOOP
    EXECUTE format('CREATE TRIGGER touch BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION touch_updated_at()', t);
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY system_jobs ON %I USING (is_system() AND household_id = current_household_id()) WITH CHECK (is_system() AND household_id = current_household_id())', t);
    EXECUTE format('CREATE POLICY read ON %I FOR SELECT USING (in_household(household_id) AND can_see_health(member_id, visibility))', t);
    EXECUTE format('CREATE POLICY write ON %I USING (in_household(household_id) AND can_change_health(member_id, visibility))', t);
  END LOOP;
END $$;
