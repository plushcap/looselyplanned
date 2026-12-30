-- Autos: each car's maintenance by mileage and by date, the parts that fit it, its sizes and specs, and what was done to
-- it. Its mileage is typed in, or read from Home Assistant. A car is something tasks and files link to, as a purchase
-- is: a job that comes due adds an ordinary task, and receipts are ordinary documents in the car's folder.

INSERT INTO role_access (household_id, role, area, level)
SELECT h.id, r.role::member_role, 'autos', r.level::access_level FROM households h CROSS JOIN (VALUES
  ('owner', 'all'), ('adult', 'all'), ('teen', 'view'), ('kid', 'none')) r(role, level)
ON CONFLICT DO NOTHING;

CREATE TABLE autos (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  -- Its year, make and model, as people say them.
  description text NOT NULL DEFAULT '',
  purchase_id uuid,
  photo_key text,
  mileage_source text NOT NULL DEFAULT 'hand' CHECK (mileage_source IN ('hand', 'home_assistant')),
  -- Its odometer in Home Assistant, when it was last asked for, and what went wrong if something did.
  ha_entity text, ha_checked_at timestamptz, ha_problem text,
  -- A job this many miles or days away gets a task, for this person.
  remind boolean NOT NULL DEFAULT true, remind_member_id uuid,
  remind_miles integer NOT NULL DEFAULT 500 CHECK (remind_miles BETWEEN 0 AND 10000),
  remind_days integer NOT NULL DEFAULT 14 CHECK (remind_days BETWEEN 0 AND 365),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid DEFAULT current_member_id(), deleted_at timestamptz,
  UNIQUE (household_id, id),
  CHECK (mileage_source = 'hand' OR ha_entity IS NOT NULL),
  FOREIGN KEY (household_id, purchase_id) REFERENCES purchases (household_id, id) ON DELETE SET NULL (purchase_id),
  FOREIGN KEY (household_id, remind_member_id) REFERENCES members (household_id, id) ON DELETE SET NULL (remind_member_id)
);

-- What the odometer said, once a day at most.
CREATE TABLE auto_readings (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  auto_id uuid NOT NULL,
  read_on date NOT NULL, miles integer NOT NULL CHECK (miles BETWEEN 0 AND 2000000),
  source text NOT NULL CHECK (source IN ('hand', 'home_assistant')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id), UNIQUE (auto_id, read_on),
  FOREIGN KEY (household_id, auto_id) REFERENCES autos (household_id, id) ON DELETE CASCADE
);

CREATE TABLE auto_jobs (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  auto_id uuid NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  -- Due every so many miles or months, whichever comes first, or once, at a mileage.
  every_miles integer CHECK (every_miles BETWEEN 1 AND 1000000),
  every_months integer CHECK (every_months BETWEEN 1 AND 600),
  once_miles integer CHECK (once_miles BETWEEN 1 AND 2000000),
  -- What it counts from until it is first logged.
  since_miles integer NOT NULL CHECK (since_miles >= 0), since_on date NOT NULL,
  -- How to do it, a step a line.
  steps text NOT NULL DEFAULT '', notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid DEFAULT current_member_id(),
  UNIQUE (household_id, id),
  -- What a job uses points at both, so it can't use another car's.
  UNIQUE (household_id, auto_id, id),
  CHECK (CASE WHEN once_miles IS NULL THEN num_nonnulls(every_miles, every_months) > 0
    ELSE num_nonnulls(every_miles, every_months) = 0 END),
  FOREIGN KEY (household_id, auto_id) REFERENCES autos (household_id, id) ON DELETE CASCADE
);
CREATE INDEX auto_jobs_auto ON auto_jobs (auto_id);
-- Pages about a job, such as a video of someone doing it.
CREATE TABLE auto_job_links (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  auto_id uuid NOT NULL, job_id uuid NOT NULL,
  title text NOT NULL DEFAULT '', url text NOT NULL CHECK (url ~* '^https?://' AND length(url) <= 2000),
  position integer NOT NULL,
  UNIQUE (household_id, id),
  FOREIGN KEY (household_id, auto_id, job_id) REFERENCES auto_jobs (household_id, auto_id, id) ON DELETE CASCADE
);
CREATE INDEX auto_job_links_job ON auto_job_links (job_id);

-- A kind of part, such as an oil filter, and each one that fits.
CREATE TABLE auto_part_kinds (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  auto_id uuid NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id), UNIQUE (household_id, auto_id, id),
  FOREIGN KEY (household_id, auto_id) REFERENCES autos (household_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX auto_part_kinds_name ON auto_part_kinds (auto_id, lower(name));
CREATE TABLE auto_parts (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  auto_id uuid NOT NULL, kind_id uuid NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 160),
  part_no text NOT NULL DEFAULT '', notes text NOT NULL DEFAULT '',
  on_hand integer NOT NULL DEFAULT 0 CHECK (on_hand BETWEEN 0 AND 10000),
  -- The one reached for first.
  is_usual boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id), UNIQUE (household_id, auto_id, id),
  FOREIGN KEY (household_id, auto_id, kind_id) REFERENCES auto_part_kinds (household_id, auto_id, id) ON DELETE CASCADE
);
CREATE INDEX auto_parts_auto ON auto_parts (auto_id);
CREATE UNIQUE INDEX auto_parts_one_usual ON auto_parts (kind_id) WHERE is_usual;
CREATE TABLE auto_part_stores (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  auto_id uuid NOT NULL, part_id uuid NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  url text NOT NULL CHECK (url ~* '^https?://' AND length(url) <= 2000),
  price_cents bigint CHECK (price_cents >= 0),
  position integer NOT NULL,
  UNIQUE (household_id, id),
  FOREIGN KEY (household_id, auto_id, part_id) REFERENCES auto_parts (household_id, auto_id, id) ON DELETE CASCADE
);
CREATE INDEX auto_part_stores_part ON auto_part_stores (part_id);

-- Sizes and specs, in cards and lines of the household's own.
CREATE TABLE auto_spec_cards (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  auto_id uuid NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  position integer NOT NULL,
  UNIQUE (household_id, id), UNIQUE (household_id, auto_id, id),
  FOREIGN KEY (household_id, auto_id) REFERENCES autos (household_id, id) ON DELETE CASCADE
);
CREATE INDEX auto_spec_cards_auto ON auto_spec_cards (auto_id);
CREATE TABLE auto_spec_lines (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  auto_id uuid NOT NULL, card_id uuid NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  value text NOT NULL DEFAULT '' CHECK (length(value) <= 300),
  position integer NOT NULL,
  UNIQUE (household_id, id), UNIQUE (household_id, auto_id, id),
  FOREIGN KEY (household_id, auto_id, card_id) REFERENCES auto_spec_cards (household_id, auto_id, id) ON DELETE CASCADE
);
CREATE INDEX auto_spec_lines_card ON auto_spec_lines (card_id);

-- What to have ready for a job: the kinds of part it uses, and lines of the specs, kept once.
CREATE TABLE auto_job_parts (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  auto_id uuid NOT NULL, job_id uuid NOT NULL, kind_id uuid NOT NULL,
  quantity integer NOT NULL DEFAULT 1 CHECK (quantity BETWEEN 1 AND 1000),
  UNIQUE (job_id, kind_id),
  FOREIGN KEY (household_id, auto_id, job_id) REFERENCES auto_jobs (household_id, auto_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, auto_id, kind_id) REFERENCES auto_part_kinds (household_id, auto_id, id) ON DELETE CASCADE
);
CREATE TABLE auto_job_specs (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  auto_id uuid NOT NULL, job_id uuid NOT NULL, line_id uuid NOT NULL,
  UNIQUE (job_id, line_id),
  FOREIGN KEY (household_id, auto_id, job_id) REFERENCES auto_jobs (household_id, auto_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, auto_id, line_id) REFERENCES auto_spec_lines (household_id, auto_id, id) ON DELETE CASCADE
);

-- Work that was done, by someone here or by a shop. One visit can do several jobs, and each starts over from it.
CREATE TABLE auto_services (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  auto_id uuid NOT NULL,
  done_on date NOT NULL, miles integer NOT NULL CHECK (miles BETWEEN 0 AND 2000000),
  -- Who did it: a shop, by its name and its contact if it has one, or a person here.
  at_shop boolean NOT NULL DEFAULT false, shop text NOT NULL DEFAULT '', contact_id uuid, member_id uuid,
  cost_cents bigint CHECK (cost_cents >= 0),
  -- What else was done, that no job is kept for.
  other text NOT NULL DEFAULT '', notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid DEFAULT current_member_id(),
  UNIQUE (household_id, id), UNIQUE (household_id, auto_id, id),
  CHECK (at_shop OR contact_id IS NULL), CHECK (NOT at_shop OR member_id IS NULL),
  FOREIGN KEY (household_id, auto_id) REFERENCES autos (household_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, contact_id) REFERENCES contacts (household_id, id) ON DELETE SET NULL (contact_id),
  FOREIGN KEY (household_id, member_id) REFERENCES members (household_id, id) ON DELETE SET NULL (member_id)
);
CREATE INDEX auto_services_auto ON auto_services (auto_id, done_on);
CREATE INDEX auto_services_contact ON auto_services (contact_id) WHERE contact_id IS NOT NULL;
-- The names stay when the job or the part is deleted: history says what was done.
CREATE TABLE auto_service_jobs (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  auto_id uuid NOT NULL, service_id uuid NOT NULL, job_id uuid, name text NOT NULL,
  UNIQUE (service_id, job_id),
  FOREIGN KEY (household_id, auto_id, service_id) REFERENCES auto_services (household_id, auto_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, auto_id, job_id) REFERENCES auto_jobs (household_id, auto_id, id) ON DELETE SET NULL (job_id)
);
CREATE INDEX auto_service_jobs_job ON auto_service_jobs (job_id) WHERE job_id IS NOT NULL;
CREATE TABLE auto_service_parts (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  auto_id uuid NOT NULL, service_id uuid NOT NULL, part_id uuid, name text NOT NULL,
  quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 1000),
  -- How many came off the shelf: fewer than were used, when the count had run out.
  taken integer NOT NULL DEFAULT 0 CHECK (taken >= 0),
  UNIQUE (service_id, part_id),
  FOREIGN KEY (household_id, auto_id, service_id) REFERENCES auto_services (household_id, auto_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, auto_id, part_id) REFERENCES auto_parts (household_id, auto_id, id) ON DELETE SET NULL (part_id)
);
CREATE INDEX auto_service_parts_part ON auto_service_parts (part_id) WHERE part_id IS NOT NULL;

-- A task for a car, and for one of its jobs when that is what it is for.
CREATE TABLE task_autos (
  id uuid NOT NULL DEFAULT uuidv7() UNIQUE,
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  task_id uuid NOT NULL, auto_id uuid NOT NULL, job_id uuid,
  PRIMARY KEY (task_id, auto_id),
  FOREIGN KEY (household_id, task_id) REFERENCES tasks (household_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, auto_id) REFERENCES autos (household_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, auto_id, job_id) REFERENCES auto_jobs (household_id, auto_id, id) ON DELETE SET NULL (job_id)
);
CREATE INDEX task_autos_auto ON task_autos (auto_id);
CREATE INDEX task_autos_job ON task_autos (job_id) WHERE job_id IS NOT NULL;

-- ── Who sees what ─────────────────────────────────────────────────────────────────────
CREATE TRIGGER touch BEFORE UPDATE ON autos FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER touch BEFORE UPDATE ON auto_jobs FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER touch BEFORE UPDATE ON auto_parts FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER touch BEFORE UPDATE ON auto_services FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
DO $$
DECLARE
  t text;
  parts text[] := ARRAY['auto_readings', 'auto_jobs', 'auto_job_links', 'auto_part_kinds', 'auto_parts', 'auto_part_stores',
    'auto_spec_cards', 'auto_spec_lines', 'auto_job_parts', 'auto_job_specs', 'auto_services', 'auto_service_jobs',
    'auto_service_parts'];
  seen text := 'in_household(household_id) AND EXISTS (SELECT 1 FROM autos a WHERE a.id = auto_id)';
BEGIN
  FOREACH t IN ARRAY parts || ARRAY['autos', 'task_autos'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY system_jobs ON %I USING (is_system() AND household_id = current_household_id()) WITH CHECK (is_system() AND household_id = current_household_id())', t);
  END LOOP;
  -- Each part of a car follows it: the car's own policy answers in the EXISTS.
  FOREACH t IN ARRAY parts LOOP
    EXECUTE format('CREATE POLICY part_read ON %I FOR SELECT USING (%s)', t, seen);
    EXECUTE format('CREATE POLICY part_insert ON %I FOR INSERT WITH CHECK (access_to(''autos'') = ''all'' AND %s)', t, seen);
    EXECUTE format('CREATE POLICY part_update ON %I FOR UPDATE USING (access_to(''autos'') = ''all'' AND %s) WITH CHECK (access_to(''autos'') = ''all'' AND %s)', t, seen, seen);
    EXECUTE format('CREATE POLICY part_delete ON %I FOR DELETE USING (access_to(''autos'') = ''all'' AND %s)', t, seen);
  END LOOP;
END $$;
CREATE POLICY area_read ON autos FOR SELECT USING (in_household(household_id) AND access_to('autos') IN ('all', 'view'));
CREATE POLICY area_insert ON autos FOR INSERT WITH CHECK (in_household(household_id) AND access_to('autos') = 'all');
CREATE POLICY area_update ON autos FOR UPDATE USING (in_household(household_id) AND access_to('autos') = 'all')
  WITH CHECK (in_household(household_id) AND access_to('autos') = 'all');
CREATE POLICY area_delete ON autos FOR DELETE USING (in_household(household_id) AND access_to('autos') = 'all');
CREATE POLICY link_read ON task_autos FOR SELECT USING (in_household(household_id)
  AND EXISTS (SELECT 1 FROM tasks t WHERE t.id = task_id) AND EXISTS (SELECT 1 FROM autos a WHERE a.id = auto_id));
CREATE POLICY link_insert ON task_autos FOR INSERT WITH CHECK (in_household(household_id) AND can_change('tasks')
  AND EXISTS (SELECT 1 FROM tasks t WHERE t.id = task_id) AND EXISTS (SELECT 1 FROM autos a WHERE a.id = auto_id));
CREATE POLICY link_delete ON task_autos FOR DELETE USING (in_household(household_id) AND can_change('tasks')
  AND EXISTS (SELECT 1 FROM tasks t WHERE t.id = task_id) AND EXISTS (SELECT 1 FROM autos a WHERE a.id = auto_id));

-- ── Its files ─────────────────────────────────────────────────────────────────────────
-- A car has a folder, as other items do. A file can also show on one of its jobs, or on work that was done.
ALTER TABLE folders ADD COLUMN auto_id uuid UNIQUE,
  ADD FOREIGN KEY (household_id, auto_id) REFERENCES autos (household_id, id) ON DELETE SET NULL (auto_id),
  DROP CONSTRAINT folders_root_check,
  ADD CONSTRAINT folders_root_check
    CHECK (root IN ('projects', 'purchases', 'trips', 'contacts', 'family', 'health', 'autos')),
  DROP CONSTRAINT folders_check,
  ADD CONSTRAINT folders_check
    CHECK (num_nonnulls(root, project_id, trip_id, contact_id, purchase_id, member_id, health_member_id, auto_id) <= 1);
INSERT INTO folders (household_id, root, name, created_by) SELECT id, 'autos', 'Autos', NULL FROM households;

ALTER TABLE document_links ADD COLUMN auto_id uuid, ADD COLUMN auto_job_id uuid, ADD COLUMN auto_service_id uuid,
  ADD FOREIGN KEY (household_id, auto_id) REFERENCES autos (household_id, id) ON DELETE CASCADE,
  ADD FOREIGN KEY (household_id, auto_job_id) REFERENCES auto_jobs (household_id, id) ON DELETE CASCADE,
  ADD FOREIGN KEY (household_id, auto_service_id) REFERENCES auto_services (household_id, id) ON DELETE CASCADE,
  DROP CONSTRAINT document_links_check,
  ADD CONSTRAINT document_links_check
    CHECK (num_nonnulls(project_id, trip_id, purchase_id, member_id, auto_id, auto_job_id, auto_service_id) = 1),
  DROP CONSTRAINT document_links_document_id_project_id_trip_id_purchase_id_m_key,
  ADD CONSTRAINT document_links_once
    UNIQUE NULLS NOT DISTINCT (document_id, project_id, trip_id, purchase_id, member_id, auto_id, auto_job_id, auto_service_id);
CREATE INDEX document_links_auto ON document_links (auto_id) WHERE auto_id IS NOT NULL;
CREATE INDEX document_links_auto_job ON document_links (auto_job_id) WHERE auto_job_id IS NOT NULL;
CREATE INDEX document_links_auto_service ON document_links (auto_service_id) WHERE auto_service_id IS NOT NULL;

DROP POLICY folders_read ON folders;
DROP POLICY folders_write_insert ON folders;
DROP POLICY folders_write_update ON folders;
DROP POLICY folders_write_delete ON folders;
DROP FUNCTION can_see_folder(uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid);
CREATE FUNCTION can_see_folder(parent uuid, project uuid, trip uuid, contact uuid, purchase uuid, person uuid,
  only_for uuid, health_person uuid, auto uuid) RETURNS boolean LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF access_to('documents') = 'none' THEN RETURN false; END IF;
  IF NOT coalesce(only_for IS NULL OR only_for = current_member_id(), false) THEN RETURN false; END IF;
  IF parent IS NOT NULL AND NOT EXISTS (SELECT 1 FROM folders x WHERE x.id = parent) THEN RETURN false; END IF;
  IF person IS NOT NULL AND NOT is_person() THEN RETURN false; END IF;
  IF health_person IS NOT NULL AND NOT coalesce(can_see_health(health_person, 'person_and_adults'), false) THEN
    RETURN false;
  END IF;
  IF num_nonnulls(project, trip, contact, purchase, person, auto) = 0 THEN RETURN true; END IF;
  IF project IS NOT NULL AND EXISTS (SELECT 1 FROM projects x WHERE x.id = project) THEN RETURN true; END IF;
  IF trip IS NOT NULL AND EXISTS (SELECT 1 FROM trips x WHERE x.id = trip) THEN RETURN true; END IF;
  IF contact IS NOT NULL AND EXISTS (SELECT 1 FROM contacts x WHERE x.id = contact) THEN RETURN true; END IF;
  IF purchase IS NOT NULL AND EXISTS (SELECT 1 FROM purchases x WHERE x.id = purchase) THEN RETURN true; END IF;
  IF auto IS NOT NULL AND EXISTS (SELECT 1 FROM autos x WHERE x.id = auto) THEN RETURN true; END IF;
  RETURN coalesce(person IS NOT NULL AND (access_to('documents') IN ('all', 'view') OR person = current_member_id()), false);
END $$;
CREATE POLICY folders_read ON folders FOR SELECT USING (in_household(household_id)
  AND can_see_folder(parent_id, project_id, trip_id, contact_id, purchase_id, member_id, private_to, health_member_id, auto_id));
CREATE POLICY folders_write_insert ON folders FOR INSERT WITH CHECK (in_household(household_id) AND can_change('documents')
  AND (access_to('documents') = 'all' OR created_by = current_member_id())
  AND can_see_folder(parent_id, project_id, trip_id, contact_id, purchase_id, member_id, private_to, health_member_id, auto_id));
CREATE POLICY folders_write_update ON folders FOR UPDATE USING (in_household(household_id) AND can_change('documents')
  AND (access_to('documents') = 'all' OR created_by = current_member_id())
  AND can_see_folder(parent_id, project_id, trip_id, contact_id, purchase_id, member_id, private_to, health_member_id, auto_id))
  WITH CHECK (in_household(household_id) AND can_change('documents')
  AND (access_to('documents') = 'all' OR created_by = current_member_id())
  AND can_see_folder(parent_id, project_id, trip_id, contact_id, purchase_id, member_id, private_to, health_member_id, auto_id));
CREATE POLICY folders_write_delete ON folders FOR DELETE USING (in_household(household_id) AND can_change('documents')
  AND (access_to('documents') = 'all' OR created_by = current_member_id())
  AND can_see_folder(parent_id, project_id, trip_id, contact_id, purchase_id, member_id, private_to, health_member_id, auto_id));

DROP POLICY link_read ON document_links;
DROP POLICY link_write_insert ON document_links;
DROP POLICY link_write_update ON document_links;
DROP POLICY link_write_delete ON document_links;
DROP FUNCTION can_see_document_link(uuid, uuid, uuid, uuid, uuid);
CREATE FUNCTION can_see_document_link(doc uuid, project uuid, trip uuid, purchase uuid, person uuid, auto uuid,
  auto_job uuid, auto_service uuid) RETURNS boolean LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF access_to('documents') = 'none' OR NOT EXISTS (SELECT 1 FROM documents d WHERE d.id = doc) THEN RETURN false; END IF;
  IF project IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM projects x WHERE x.id = project); END IF;
  IF trip IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM trips x WHERE x.id = trip); END IF;
  IF purchase IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM purchases x WHERE x.id = purchase); END IF;
  IF auto IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM autos x WHERE x.id = auto); END IF;
  IF auto_job IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM auto_jobs x WHERE x.id = auto_job); END IF;
  IF auto_service IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM auto_services x WHERE x.id = auto_service); END IF;
  RETURN is_person() AND coalesce(access_to('documents') IN ('all', 'view') OR person = current_member_id(), false);
END $$;
CREATE POLICY link_read ON document_links FOR SELECT USING (in_household(household_id)
  AND can_see_document_link(document_id, project_id, trip_id, purchase_id, member_id, auto_id, auto_job_id, auto_service_id));
CREATE POLICY link_write_insert ON document_links FOR INSERT WITH CHECK (in_household(household_id) AND can_change('documents')
  AND can_see_document_link(document_id, project_id, trip_id, purchase_id, member_id, auto_id, auto_job_id, auto_service_id));
CREATE POLICY link_write_update ON document_links FOR UPDATE USING (in_household(household_id) AND can_change('documents')
  AND can_see_document_link(document_id, project_id, trip_id, purchase_id, member_id, auto_id, auto_job_id, auto_service_id))
  WITH CHECK (in_household(household_id) AND can_change('documents')
  AND can_see_document_link(document_id, project_id, trip_id, purchase_id, member_id, auto_id, auto_job_id, auto_service_id));
CREATE POLICY link_write_delete ON document_links FOR DELETE USING (in_household(household_id) AND can_change('documents')
  AND can_see_document_link(document_id, project_id, trip_id, purchase_id, member_id, auto_id, auto_job_id, auto_service_id));
