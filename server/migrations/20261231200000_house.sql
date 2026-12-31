-- House: a home's rooms and their paint, its routine maintenance, the supplies it uses, and its appliances. The home and each
-- appliance are purchases, work with an end is a project, and routine maintenance is a repeating task. What a car keeps of its
-- parts, sizes and routines a purchase can keep too, in the same tables.

-- ── Parts, sizes and routines are a car's or a purchase's ─────────────────────────────
ALTER TABLE auto_part_kinds RENAME TO part_kinds;
ALTER TABLE auto_parts RENAME TO parts;
ALTER TABLE auto_part_stores RENAME TO part_stores;
ALTER TABLE auto_spec_cards RENAME TO spec_cards;
ALTER TABLE auto_spec_lines RENAME TO spec_lines;
ALTER TABLE auto_routine_parts RENAME TO routine_parts;
ALTER TABLE routine_links RENAME TO web_links;
ALTER INDEX auto_part_kinds_name RENAME TO part_kinds_name;
ALTER INDEX auto_parts_auto RENAME TO parts_owner;
ALTER INDEX auto_parts_one_usual RENAME TO parts_one_usual;
ALTER INDEX auto_part_stores_part RENAME TO part_stores_part;
ALTER INDEX auto_spec_cards_auto RENAME TO spec_cards_auto;
ALTER INDEX auto_spec_lines_card RENAME TO spec_lines_card;
ALTER INDEX routine_links_routine RENAME TO web_links_routine;

-- These name the car or the purchase they belong to, and `owner_id` is whichever it is: what hangs off them names that,
-- so it can't point at another's.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['routines', 'part_kinds', 'spec_cards'] LOOP
    EXECUTE format('ALTER TABLE %I ALTER COLUMN auto_id DROP NOT NULL, ADD COLUMN purchase_id uuid,
      ADD COLUMN owner_id uuid NOT NULL GENERATED ALWAYS AS (coalesce(auto_id, purchase_id)) STORED,
      ADD CHECK (num_nonnulls(auto_id, purchase_id) = 1), ADD UNIQUE (household_id, owner_id, id),
      ADD FOREIGN KEY (household_id, purchase_id) REFERENCES purchases (household_id, id) ON DELETE CASCADE', t);
    EXECUTE format('CREATE INDEX %I ON %I (purchase_id) WHERE purchase_id IS NOT NULL', t || '_purchase', t);
  END LOOP;
END $$;
-- Whether `since_on` is a day someone said it was done, rather than the day it was added.
ALTER TABLE routines ADD COLUMN since_done boolean NOT NULL DEFAULT false;
DROP INDEX part_kinds_name;
CREATE UNIQUE INDEX part_kinds_name ON part_kinds (owner_id, lower(name));
-- A house counts no miles.
ALTER TABLE routines ALTER COLUMN since_miles DROP NOT NULL,
  ADD CHECK (auto_id IS NULL OR since_miles IS NOT NULL);
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT c.conname, c.conrelid::regclass AS t FROM pg_constraint c
    WHERE c.contype = 'f' AND c.conrelid IN ('parts'::regclass, 'spec_lines'::regclass, 'routine_parts'::regclass)
      AND c.confrelid IN ('part_kinds'::regclass, 'spec_cards'::regclass, 'routines'::regclass) LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.t, r.conname);
  END LOOP;
END $$;
ALTER TABLE parts RENAME COLUMN auto_id TO owner_id;
ALTER TABLE part_stores RENAME COLUMN auto_id TO owner_id;
ALTER TABLE spec_lines RENAME COLUMN auto_id TO owner_id;
ALTER TABLE routine_parts RENAME COLUMN auto_id TO owner_id;
ALTER TABLE parts ADD FOREIGN KEY (household_id, owner_id, kind_id) REFERENCES part_kinds (household_id, owner_id, id) ON DELETE CASCADE;
ALTER TABLE spec_lines ADD FOREIGN KEY (household_id, owner_id, card_id) REFERENCES spec_cards (household_id, owner_id, id) ON DELETE CASCADE;
-- Where in the house each goes: one task can change three filters of two sizes.
ALTER TABLE routine_parts ADD COLUMN place text NOT NULL DEFAULT '' CHECK (length(place) <= 80),
  DROP CONSTRAINT auto_routine_parts_routine_id_kind_id_key, ADD UNIQUE (routine_id, kind_id, place),
  ADD FOREIGN KEY (household_id, owner_id, routine_id) REFERENCES routines (household_id, owner_id, id) ON DELETE CASCADE,
  ADD FOREIGN KEY (household_id, owner_id, kind_id) REFERENCES part_kinds (household_id, owner_id, id) ON DELETE CASCADE;
-- Videos and pages about a routine, a project or a purchase.
ALTER TABLE web_links ALTER COLUMN routine_id DROP NOT NULL, ADD COLUMN project_id uuid, ADD COLUMN purchase_id uuid,
  ADD CHECK (num_nonnulls(routine_id, project_id, purchase_id) = 1),
  ADD FOREIGN KEY (household_id, project_id) REFERENCES projects (household_id, id) ON DELETE CASCADE,
  ADD FOREIGN KEY (household_id, purchase_id) REFERENCES purchases (household_id, id) ON DELETE CASCADE;
CREATE INDEX web_links_project ON web_links (project_id) WHERE project_id IS NOT NULL;
CREATE INDEX web_links_purchase ON web_links (purchase_id) WHERE purchase_id IS NOT NULL;

-- ── A house ───────────────────────────────────────────────────────────────────────────
-- A room, or the outside.
CREATE TABLE rooms (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  home_id uuid NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  is_outside boolean NOT NULL DEFAULT false,
  notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid DEFAULT current_member_id(),
  UNIQUE (household_id, id), UNIQUE (household_id, home_id, id),
  FOREIGN KEY (household_id, home_id) REFERENCES purchases (household_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX rooms_name ON rooms (home_id, lower(name));
CREATE TABLE paints (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  room_id uuid NOT NULL,
  -- What is painted: the walls, the trim.
  place text NOT NULL CHECK (length(place) BETWEEN 1 AND 80),
  brand text NOT NULL DEFAULT '', color text NOT NULL DEFAULT '', code text NOT NULL DEFAULT '', finish text NOT NULL DEFAULT '',
  -- About how it looks, to tell it from the others on a screen.
  swatch text CHECK (swatch ~ '^#[0-9a-f]{6}$'),
  painted_on date, left_over text NOT NULL DEFAULT '', notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  FOREIGN KEY (household_id, room_id) REFERENCES rooms (household_id, id) ON DELETE CASCADE
);
CREATE INDEX paints_room ON paints (room_id);
-- The house an appliance is in, and the room.
ALTER TABLE purchases ADD COLUMN home_id uuid, ADD COLUMN room_id uuid,
  ADD CHECK (home_id <> id),
  ADD FOREIGN KEY (household_id, home_id) REFERENCES purchases (household_id, id) ON DELETE SET NULL (home_id),
  ADD FOREIGN KEY (household_id, home_id, room_id) REFERENCES rooms (household_id, home_id, id) ON DELETE SET NULL (room_id);
CREATE INDEX purchases_home ON purchases (home_id) WHERE home_id IS NOT NULL;
CREATE INDEX purchases_room ON purchases (room_id) WHERE room_id IS NOT NULL;
-- The appliance a house's part is for, such as the dishwasher its rack wheels fit.
ALTER TABLE parts ADD COLUMN appliance_id uuid,
  ADD FOREIGN KEY (household_id, appliance_id) REFERENCES purchases (household_id, id) ON DELETE SET NULL (appliance_id);
CREATE INDEX parts_appliance ON parts (appliance_id) WHERE appliance_id IS NOT NULL;

CREATE TABLE task_rooms (
  id uuid NOT NULL DEFAULT uuidv7() UNIQUE,
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  task_id uuid NOT NULL, room_id uuid NOT NULL,
  PRIMARY KEY (task_id, room_id),
  FOREIGN KEY (household_id, task_id) REFERENCES tasks (household_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, room_id) REFERENCES rooms (household_id, id) ON DELETE CASCADE
);
CREATE INDEX task_rooms_room ON task_rooms (room_id);
CREATE TABLE project_rooms (
  id uuid NOT NULL DEFAULT uuidv7() UNIQUE,
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  project_id uuid NOT NULL, room_id uuid NOT NULL,
  PRIMARY KEY (project_id, room_id),
  FOREIGN KEY (household_id, project_id) REFERENCES projects (household_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, room_id) REFERENCES rooms (household_id, id) ON DELETE CASCADE
);
CREATE INDEX project_rooms_room ON project_rooms (room_id);

-- The house or the appliance that a project's work is on, rather than something bought for it: its price isn't spent there.
ALTER TABLE project_purchases ADD COLUMN is_about boolean NOT NULL DEFAULT false;
UPDATE project_purchases l SET is_about = true FROM purchases p JOIN purchase_categories c ON c.id = p.category_id
  WHERE p.id = l.purchase_id AND c.kind = 'property';

-- What was learned the time a task was done, which the next one doesn't start with.
ALTER TABLE tasks ADD COLUMN done_notes text NOT NULL DEFAULT '';
-- And the supplies that turn of routine maintenance used. The name stays when the supply is deleted.
CREATE TABLE task_parts (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  owner_id uuid NOT NULL, task_id uuid NOT NULL, part_id uuid, name text NOT NULL,
  place text NOT NULL DEFAULT '' CHECK (length(place) <= 80),
  quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 1000),
  -- How many came off the count: fewer than were used, when it had run out.
  taken integer NOT NULL DEFAULT 0 CHECK (taken >= 0),
  UNIQUE (household_id, id), UNIQUE (task_id, part_id, place),
  FOREIGN KEY (household_id, owner_id) REFERENCES purchases (household_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, task_id) REFERENCES tasks (household_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, owner_id, part_id) REFERENCES parts (household_id, owner_id, id) ON DELETE SET NULL (part_id)
);
CREATE INDEX task_parts_owner ON task_parts (owner_id);
CREATE INDEX task_parts_part ON task_parts (part_id) WHERE part_id IS NOT NULL;

-- ── Who sees what ─────────────────────────────────────────────────────────────────────
CREATE TRIGGER touch BEFORE UPDATE ON rooms FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER touch BEFORE UPDATE ON paints FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
DO $$
DECLARE
  t text;
  a text;
  seen text;
  mine text;
  cars text := 'access_to(''autos'') = ''all'' AND can_change(''autos'')';
  things text := 'access_to(''purchases'') = ''all'' AND can_change(''purchases'')';
BEGIN
  FOREACH t IN ARRAY ARRAY['rooms', 'paints', 'task_rooms', 'project_rooms', 'task_parts'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY system_jobs ON %I USING (is_system() AND household_id = current_household_id()) WITH CHECK (is_system() AND household_id = current_household_id())', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['task', 'project'] LOOP
    seen := format('in_household(household_id) AND EXISTS (SELECT 1 FROM %1$ss x WHERE x.id = %1$s_id) AND EXISTS (SELECT 1 FROM rooms r WHERE r.id = room_id)', t);
    EXECUTE format('CREATE POLICY link_read ON %s_rooms FOR SELECT USING (%s)', t, seen);
    EXECUTE format('CREATE POLICY link_insert ON %s_rooms FOR INSERT WITH CHECK (can_change(%L) AND %s)', t, t || 's', seen);
    EXECUTE format('CREATE POLICY link_delete ON %s_rooms FOR DELETE USING (can_change(%L) AND %s)', t, t || 's', seen);
  END LOOP;
  -- Each part follows the car or the purchase it is of, and is changed by whoever may change that.
  FOREACH t IN ARRAY ARRAY['routines', 'part_kinds', 'parts', 'part_stores', 'spec_cards', 'spec_lines', 'routine_parts',
    'web_links', 'task_parts', 'rooms', 'paints'] LOOP
    a := 'EXISTS (SELECT 1 FROM autos a WHERE a.id = owner_id)';
    seen := 'EXISTS (SELECT 1 FROM purchases p WHERE p.id = owner_id)';
    CASE t
      WHEN 'rooms' THEN
        -- Of the room, by its table: a purchase has a home_id too.
        seen := 'EXISTS (SELECT 1 FROM purchases p WHERE p.id = rooms.home_id)';
        mine := things || ' AND ' || seen;
      WHEN 'paints' THEN
        seen := 'EXISTS (SELECT 1 FROM rooms r WHERE r.id = room_id)';
        mine := things || ' AND ' || seen;
      WHEN 'web_links' THEN
        seen := '(EXISTS (SELECT 1 FROM routines r WHERE r.id = routine_id) OR EXISTS (SELECT 1 FROM projects j WHERE j.id = project_id)
          OR EXISTS (SELECT 1 FROM purchases p WHERE p.id = purchase_id))';
        mine := format('(%s AND EXISTS (SELECT 1 FROM routines r WHERE r.id = routine_id AND r.auto_id IS NOT NULL)
          OR %s AND (EXISTS (SELECT 1 FROM routines r WHERE r.id = routine_id AND r.purchase_id IS NOT NULL)
            OR EXISTS (SELECT 1 FROM purchases p WHERE p.id = purchase_id))
          OR access_to(''projects'') = ''all'' AND can_change(''projects'') AND EXISTS (SELECT 1 FROM projects j WHERE j.id = project_id))', cars, things);
      ELSE
        mine := format('(%s AND %s OR %s AND %s)', cars, a, things, seen);
        seen := format('(%s OR %s)', a, seen);
    END CASE;
    IF t = 'task_parts' THEN seen := seen || ' AND EXISTS (SELECT 1 FROM tasks t WHERE t.id = task_id)'; mine := mine || ' AND ' || seen; END IF;
    FOREACH a IN ARRAY ARRAY['read', 'insert', 'update', 'delete'] LOOP
      EXECUTE format('DROP POLICY IF EXISTS part_%s ON %I', a, t);
    END LOOP;
    EXECUTE format('CREATE POLICY part_read ON %I FOR SELECT USING (in_household(household_id) AND %s)', t, seen);
    EXECUTE format('CREATE POLICY part_insert ON %I FOR INSERT WITH CHECK (in_household(household_id) AND %s)', t, mine);
    EXECUTE format('CREATE POLICY part_update ON %I FOR UPDATE USING (in_household(household_id) AND %s) WITH CHECK (in_household(household_id) AND %s)', t, mine, mine);
    EXECUTE format('CREATE POLICY part_delete ON %I FOR DELETE USING (in_household(household_id) AND %s)', t, mine);
  END LOOP;
END $$;

-- ── Its files ─────────────────────────────────────────────────────────────────────────
-- A file can show on a room. It is kept in the house's folder, as a routine's is.
ALTER TABLE document_links ADD COLUMN room_id uuid,
  ADD FOREIGN KEY (household_id, room_id) REFERENCES rooms (household_id, id) ON DELETE CASCADE,
  DROP CONSTRAINT document_links_check,
  ADD CONSTRAINT document_links_check
    CHECK (num_nonnulls(project_id, trip_id, purchase_id, member_id, auto_id, routine_id, auto_service_id, room_id) = 1),
  DROP CONSTRAINT document_links_once,
  ADD CONSTRAINT document_links_once
    UNIQUE NULLS NOT DISTINCT (document_id, project_id, trip_id, purchase_id, member_id, auto_id, routine_id, auto_service_id, room_id);
CREATE INDEX document_links_room ON document_links (room_id) WHERE room_id IS NOT NULL;
DROP POLICY link_read ON document_links;
DROP POLICY link_write_insert ON document_links;
DROP POLICY link_write_update ON document_links;
DROP POLICY link_write_delete ON document_links;
DROP FUNCTION can_see_document_link(uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid);
CREATE FUNCTION can_see_document_link(doc uuid, project uuid, trip uuid, purchase uuid, person uuid, auto uuid,
  routine uuid, auto_service uuid, room uuid) RETURNS boolean LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF access_to('documents') = 'none' OR NOT EXISTS (SELECT 1 FROM documents d WHERE d.id = doc) THEN RETURN false; END IF;
  IF project IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM projects x WHERE x.id = project); END IF;
  IF trip IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM trips x WHERE x.id = trip); END IF;
  IF purchase IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM purchases x WHERE x.id = purchase); END IF;
  IF auto IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM autos x WHERE x.id = auto); END IF;
  IF routine IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM routines x WHERE x.id = routine); END IF;
  IF auto_service IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM auto_services x WHERE x.id = auto_service); END IF;
  IF room IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM rooms x WHERE x.id = room); END IF;
  RETURN is_person() AND coalesce(access_to('documents') IN ('all', 'view') OR person = current_member_id(), false);
END $$;
CREATE POLICY link_read ON document_links FOR SELECT USING (in_household(household_id)
  AND can_see_document_link(document_id, project_id, trip_id, purchase_id, member_id, auto_id, routine_id, auto_service_id, room_id));
CREATE POLICY link_write_insert ON document_links FOR INSERT WITH CHECK (in_household(household_id) AND can_change('documents')
  AND can_see_document_link(document_id, project_id, trip_id, purchase_id, member_id, auto_id, routine_id, auto_service_id, room_id));
CREATE POLICY link_write_update ON document_links FOR UPDATE USING (in_household(household_id) AND can_change('documents')
  AND can_see_document_link(document_id, project_id, trip_id, purchase_id, member_id, auto_id, routine_id, auto_service_id, room_id))
  WITH CHECK (in_household(household_id) AND can_change('documents')
  AND can_see_document_link(document_id, project_id, trip_id, purchase_id, member_id, auto_id, routine_id, auto_service_id, room_id));
CREATE POLICY link_write_delete ON document_links FOR DELETE USING (in_household(household_id) AND can_change('documents')
  AND can_see_document_link(document_id, project_id, trip_id, purchase_id, member_id, auto_id, routine_id, auto_service_id, room_id));
