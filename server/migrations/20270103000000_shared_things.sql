-- One record for everything the household looks after: its houses, its cars, and stuff such as an appliance or a tool.
-- "Assets" here, and never on a page. Each keeps its own maintenance, history, parts, sizes, warranties, files and links.
-- A purchase is only money spent, and says what it was for. Tasks get links and files of their own.

-- What was asked before was asked of records that move: the agents ask again.
WITH ended AS (UPDATE approvals SET status = 'expired' WHERE status = 'pending' RETURNING agent_activity_id)
UPDATE agent_activity SET outcome = 'expired' WHERE id IN (SELECT agent_activity_id FROM ended);

-- ── The policies of what changes, written again at the end ───────────────────────────
DO $$
DECLARE
  p record;
BEGIN
  FOR p IN SELECT tablename, policyname FROM pg_policies WHERE schemaname = 'public' AND policyname <> 'system_jobs' AND tablename IN (
      'autos', 'warranties', 'rooms', 'routines', 'part_kinds', 'parts', 'part_stores', 'spec_cards', 'spec_lines', 'routine_parts',
      'auto_readings', 'auto_services', 'auto_service_routines', 'auto_service_parts', 'auto_routine_specs', 'task_parts',
      'task_autos', 'project_autos', 'web_link_items', 'folders', 'paints', 'purchase_categories') LOOP
    EXECUTE format('DROP POLICY %I ON %I', p.policyname, p.tablename);
  END LOOP;
END $$;
DROP FUNCTION can_see_folder(uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid);

-- ── Which purchases are a house or stuff ─────────────────────────────────────────────
-- A house is one in a category for property, or that keeps what only a house does. Stuff is what has more than money to
-- it: a place, a model, a warranty, sizes, work done on it, or a category of things one keeps. It takes the purchase's id,
-- so all that was on it stays on it, and the money goes on in a purchase of its own. A car's purchase stays the car's, one
-- in a category for property, such as a motorhome's, included, unless that keeps what only a house does. What a deleted car
-- was bought with is no car's: what is known of it would go with the car.
CREATE TEMP TABLE moved ON COMMIT DROP AS
  SELECT p.id, p.household_id, uuidv7() AS purchase_id, CASE WHEN p.home_id IS NULL AND (
      (EXISTS (SELECT 1 FROM purchase_categories c WHERE c.id = p.category_id AND c.kind = 'property')
        AND NOT EXISTS (SELECT 1 FROM autos a WHERE a.purchase_id = p.id))
      OR EXISTS (SELECT 1 FROM rooms x WHERE x.home_id = p.id) OR EXISTS (SELECT 1 FROM routines x WHERE x.purchase_id = p.id)
      OR EXISTS (SELECT 1 FROM part_kinds x WHERE x.purchase_id = p.id) OR EXISTS (SELECT 1 FROM purchases x WHERE x.home_id = p.id))
    THEN 'house' ELSE 'stuff' END AS kind
  FROM purchases p;
DELETE FROM moved m USING purchases p WHERE p.id = m.id AND m.kind = 'stuff' AND (
  EXISTS (SELECT 1 FROM autos a WHERE a.purchase_id = p.id AND (a.deleted_at IS NULL OR p.deleted_at IS NOT NULL))
  OR NOT (p.home_id IS NOT NULL OR p.model <> '' OR p.serial <> '' OR p.location <> ''
    OR EXISTS (SELECT 1 FROM warranties x WHERE x.purchase_id = p.id)
    OR EXISTS (SELECT 1 FROM spec_cards x WHERE x.purchase_id = p.id)
    OR EXISTS (SELECT 1 FROM rooms x WHERE x.home_id = p.id) OR EXISTS (SELECT 1 FROM routines x WHERE x.purchase_id = p.id)
    OR EXISTS (SELECT 1 FROM part_kinds x WHERE x.purchase_id = p.id)
    OR EXISTS (SELECT 1 FROM parts x WHERE x.appliance_id = p.id)
    OR EXISTS (SELECT 1 FROM project_purchases x WHERE x.purchase_id = p.id AND x.is_about)
    OR EXISTS (SELECT 1 FROM purchase_categories c WHERE c.id = p.category_id AND c.icon IN
      ('refrigerator', 'laptop', 'sofa', 'wrench', 'trees', 'sailboat', 'bike', 'dumbbell', 'music', 'gem'))));

-- ── The record ───────────────────────────────────────────────────────────────────────
ALTER TABLE autos RENAME TO assets;
ALTER TABLE assets
  ADD COLUMN kind text NOT NULL DEFAULT 'auto' CHECK (kind IN ('auto', 'house', 'stuff')),
  ADD COLUMN make text NOT NULL DEFAULT '',
  ADD COLUMN model text NOT NULL DEFAULT '',
  ADD COLUMN serial text NOT NULL DEFAULT '',
  ADD COLUMN notes text NOT NULL DEFAULT '',
  ADD COLUMN status text NOT NULL DEFAULT 'in_use' CHECK (status IN ('in_use', 'stored', 'gone')),
  -- A house's address, or where stuff is when that is no room of a house.
  ADD COLUMN place text NOT NULL DEFAULT '',
  ADD COLUMN category_id uuid,
  ADD COLUMN home_id uuid,
  ADD COLUMN room_id uuid,
  DROP CONSTRAINT autos_name_check,
  ADD CONSTRAINT assets_name_check CHECK (length(name) BETWEEN 1 AND 160),
  ADD CONSTRAINT assets_in_a_house CHECK (kind = 'stuff' OR (home_id IS NULL AND room_id IS NULL)),
  ADD FOREIGN KEY (household_id, category_id) REFERENCES purchase_categories (household_id, id) ON DELETE SET NULL (category_id),
  ADD FOREIGN KEY (household_id, home_id) REFERENCES assets (household_id, id) ON DELETE SET NULL (home_id);
ALTER TABLE assets ALTER COLUMN kind DROP DEFAULT;
ALTER TABLE assets RENAME CONSTRAINT autos_household_id_id_key TO assets_household_id_id_key;
ALTER TABLE assets RENAME CONSTRAINT autos_pkey TO assets_pkey;

INSERT INTO assets (id, household_id, kind, name, model, serial, notes, place, category_id, created_at, created_by, deleted_at)
  SELECT p.id, p.household_id, m.kind, p.item, p.model, p.serial, p.notes, p.location, CASE m.kind WHEN 'stuff' THEN p.category_id END,
    p.created_at, p.created_by, p.deleted_at FROM purchases p JOIN moved m ON m.id = p.id;
UPDATE assets a SET home_id = p.home_id, room_id = p.room_id FROM purchases p JOIN moved m ON m.id = p.id
  WHERE a.id = p.id AND m.kind = 'stuff' AND p.home_id IS NOT NULL;

-- What keeps its id points at the record now.
ALTER TABLE rooms DROP CONSTRAINT rooms_household_id_home_id_fkey,
  ADD FOREIGN KEY (household_id, home_id) REFERENCES assets (household_id, id) ON DELETE CASCADE;
ALTER TABLE assets ADD FOREIGN KEY (household_id, home_id, room_id) REFERENCES rooms (household_id, home_id, id) ON DELETE SET NULL (room_id);
CREATE INDEX assets_kind ON assets (household_id, kind) WHERE deleted_at IS NULL;
CREATE INDEX assets_home ON assets (home_id) WHERE home_id IS NOT NULL;
CREATE INDEX assets_room ON assets (room_id) WHERE room_id IS NOT NULL;
CREATE INDEX assets_category ON assets (category_id) WHERE category_id IS NOT NULL;

-- ── What a purchase was for ──────────────────────────────────────────────────────────
INSERT INTO purchases (id, household_id, item, store, purchased_on, price_cents, order_no, category_id, created_at, created_by, deleted_at)
  SELECT m.purchase_id, p.household_id, p.item, p.store, p.purchased_on, p.price_cents, p.order_no, p.category_id, p.created_at, p.created_by, p.deleted_at
    FROM purchases p JOIN moved m ON m.id = p.id;
CREATE TABLE asset_purchases (
  id uuid NOT NULL UNIQUE DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households (id),
  asset_id uuid NOT NULL,
  purchase_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (asset_id, purchase_id),
  FOREIGN KEY (household_id, asset_id) REFERENCES assets (household_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, purchase_id) REFERENCES purchases (household_id, id) ON DELETE CASCADE
);
CREATE INDEX asset_purchases_purchase ON asset_purchases (purchase_id);
INSERT INTO asset_purchases (household_id, asset_id, purchase_id) SELECT household_id, id, purchase_id FROM moved;
INSERT INTO asset_purchases (household_id, asset_id, purchase_id) SELECT a.household_id, a.id, coalesce(m.purchase_id, a.purchase_id)
  FROM assets a LEFT JOIN moved m ON m.id = a.purchase_id WHERE a.purchase_id IS NOT NULL;
-- What was written on a car's purchase is the car's.
UPDATE assets a SET model = p.model, serial = p.serial FROM purchases p WHERE p.id = a.purchase_id;
UPDATE purchases p SET notes = concat_ws(E'\n', nullif(p.notes, ''), 'Where it is: ' || concat_ws(', ',
    (SELECT h.name FROM assets h WHERE h.id = p.home_id), (SELECT r.name FROM rooms r WHERE r.id = p.room_id), nullif(p.location, '')))
  WHERE (p.location <> '' OR p.home_id IS NOT NULL) AND p.id NOT IN (SELECT id FROM moved);

-- ── Warranties ───────────────────────────────────────────────────────────────────────
ALTER TABLE warranties
  ADD COLUMN asset_id uuid,
  ADD COLUMN ends_miles integer CHECK (ends_miles BETWEEN 1 AND 2000000),
  ALTER COLUMN covered_until DROP NOT NULL,
  ALTER COLUMN purchase_id DROP NOT NULL,
  ADD CONSTRAINT warranties_end CHECK (num_nonnulls(covered_until, ends_miles) >= 1),
  DROP CONSTRAINT warranties_household_id_purchase_id_fkey;
UPDATE warranties w SET asset_id = m.id, purchase_id = m.purchase_id FROM moved m WHERE m.id = w.purchase_id;
UPDATE warranties w SET asset_id = (SELECT a.id FROM assets a WHERE a.purchase_id = w.purchase_id ORDER BY a.deleted_at IS NOT NULL, a.id LIMIT 1) WHERE asset_id IS NULL;
ALTER TABLE warranties ALTER COLUMN asset_id SET NOT NULL,
  ADD FOREIGN KEY (household_id, asset_id) REFERENCES assets (household_id, id) ON DELETE CASCADE,
  ADD FOREIGN KEY (household_id, purchase_id) REFERENCES purchases (household_id, id) ON DELETE SET NULL (purchase_id);
CREATE INDEX warranties_asset ON warranties (asset_id);

-- ── Parts, sizes and routine maintenance: one owner, of any kind ─────────────────────
ALTER TABLE routine_parts DROP CONSTRAINT routine_parts_household_id_owner_id_kind_id_fkey, DROP CONSTRAINT routine_parts_household_id_owner_id_routine_id_fkey;
ALTER TABLE parts DROP CONSTRAINT parts_household_id_owner_id_kind_id_fkey, DROP CONSTRAINT parts_household_id_appliance_id_fkey;
ALTER TABLE spec_lines DROP CONSTRAINT spec_lines_household_id_owner_id_card_id_fkey;
ALTER TABLE auto_routine_specs DROP CONSTRAINT auto_routine_specs_household_id_auto_id_line_id_fkey, DROP CONSTRAINT auto_routine_specs_household_id_auto_id_routine_id_fkey;
ALTER TABLE auto_service_routines DROP CONSTRAINT auto_service_routines_household_id_auto_id_routine_id_fkey;
UPDATE spec_cards c SET position = c.position + 1000 FROM assets a WHERE c.purchase_id = a.purchase_id;
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['routines', 'part_kinds', 'spec_cards'] LOOP
    EXECUTE format('ALTER TABLE %I DROP COLUMN owner_id, ADD COLUMN asset_id uuid', t);
    EXECUTE format('UPDATE %I x SET asset_id = coalesce(x.auto_id, (SELECT m.id FROM moved m WHERE m.id = x.purchase_id),
      (SELECT a.id FROM assets a WHERE a.purchase_id = x.purchase_id ORDER BY a.deleted_at IS NOT NULL, a.id LIMIT 1))', t);
    EXECUTE format('ALTER TABLE %I ALTER COLUMN asset_id SET NOT NULL, DROP COLUMN auto_id, DROP COLUMN purchase_id,
      ADD FOREIGN KEY (household_id, asset_id) REFERENCES assets (household_id, id) ON DELETE CASCADE', t);
    EXECUTE format('CREATE INDEX %I ON %I (asset_id)', t || '_asset', t);
  END LOOP;
END $$;
ALTER TABLE part_kinds ADD UNIQUE (household_id, asset_id, id);
ALTER TABLE spec_cards ADD UNIQUE (household_id, asset_id, id);
CREATE UNIQUE INDEX part_kinds_name ON part_kinds (asset_id, lower(name));
ALTER TABLE parts RENAME COLUMN owner_id TO asset_id;
ALTER TABLE part_stores RENAME COLUMN owner_id TO asset_id;
ALTER TABLE spec_lines RENAME COLUMN owner_id TO asset_id;
UPDATE spec_lines l SET asset_id = c.asset_id FROM spec_cards c WHERE c.id = l.card_id AND c.asset_id <> l.asset_id;
-- Something that leaves a house takes its parts along, and where to buy them.
ALTER TABLE part_stores DROP CONSTRAINT auto_part_stores_household_id_auto_id_part_id_fkey,
  ADD FOREIGN KEY (household_id, asset_id, part_id) REFERENCES parts (household_id, asset_id, id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE parts ADD FOREIGN KEY (household_id, asset_id, kind_id) REFERENCES part_kinds (household_id, asset_id, id) ON DELETE CASCADE;
UPDATE parts SET appliance_id = NULL WHERE appliance_id NOT IN (SELECT id FROM assets);
ALTER TABLE parts ADD FOREIGN KEY (household_id, appliance_id) REFERENCES assets (household_id, id) ON DELETE SET NULL (appliance_id);
ALTER TABLE spec_lines ADD FOREIGN KEY (household_id, asset_id, card_id) REFERENCES spec_cards (household_id, asset_id, id) ON DELETE CASCADE;
-- Maintenance of an appliance may use what its house keeps on hand.
ALTER TABLE routine_parts DROP COLUMN owner_id,
  ADD FOREIGN KEY (household_id, routine_id) REFERENCES routines (household_id, id) ON DELETE CASCADE,
  ADD FOREIGN KEY (household_id, kind_id) REFERENCES part_kinds (household_id, id) ON DELETE CASCADE;
CREATE INDEX routine_parts_kind ON routine_parts (kind_id);
ALTER TABLE auto_routine_specs RENAME TO routine_specs;
ALTER TABLE routine_specs DROP COLUMN auto_id,
  ADD FOREIGN KEY (household_id, routine_id) REFERENCES routines (household_id, id) ON DELETE CASCADE,
  ADD FOREIGN KEY (household_id, line_id) REFERENCES spec_lines (household_id, id) ON DELETE CASCADE;
CREATE INDEX routine_specs_line ON routine_specs (line_id);

-- ── What tasks and projects are about ────────────────────────────────────────────────
ALTER TABLE task_autos RENAME TO task_assets;
ALTER TABLE task_assets RENAME COLUMN auto_id TO asset_id;
ALTER INDEX task_autos_auto RENAME TO task_assets_asset;
ALTER TABLE project_autos RENAME TO project_assets;
ALTER TABLE project_assets RENAME COLUMN auto_id TO asset_id;
ALTER INDEX project_autos_auto RENAME TO project_assets_asset;
INSERT INTO task_assets (household_id, task_id, asset_id) SELECT l.household_id, l.task_id, l.purchase_id FROM task_purchases l JOIN moved m ON m.id = l.purchase_id
  ON CONFLICT DO NOTHING;
DELETE FROM task_purchases l USING moved m WHERE m.id = l.purchase_id;
-- The work was on it. One whose price counted in a project still counts there, as the money it was.
INSERT INTO project_assets (household_id, project_id, asset_id) SELECT l.household_id, l.project_id, coalesce(m.id, a.id)
  FROM project_purchases l LEFT JOIN moved m ON m.id = l.purchase_id LEFT JOIN assets a ON a.purchase_id = l.purchase_id
  WHERE (l.is_about OR m.kind = 'house') AND coalesce(m.id, a.id) IS NOT NULL ON CONFLICT DO NOTHING;
DELETE FROM project_purchases l USING moved m WHERE m.id = l.purchase_id AND (l.is_about OR m.kind = 'house');
DELETE FROM project_purchases l USING assets a WHERE a.purchase_id = l.purchase_id AND l.is_about;
ALTER TABLE project_purchases DROP COLUMN is_about;
UPDATE project_purchases l SET purchase_id = m.purchase_id FROM moved m WHERE m.id = l.purchase_id;

-- Maintenance of something in a house is that thing's, and the house shows it with its own.
UPDATE routines r SET asset_id = x.thing FROM (
  SELECT r.id, (SELECT a.id FROM tasks t JOIN task_assets l ON l.task_id = t.id JOIN assets a ON a.id = l.asset_id
      WHERE t.routine_id = r.id AND t.deleted_at IS NULL AND a.home_id = r.asset_id AND a.deleted_at IS NULL
      ORDER BY t.completed_at DESC NULLS FIRST, t.id DESC, a.id LIMIT 1) AS thing FROM routines r) x
  WHERE x.id = r.id AND x.thing IS NOT NULL;
-- Every turn of it is linked to what it is for, and to the house it is in only where the house itself was meant.
INSERT INTO task_assets (household_id, task_id, asset_id) SELECT t.household_id, t.id, r.asset_id FROM tasks t JOIN routines r ON r.id = t.routine_id ON CONFLICT DO NOTHING;
DELETE FROM task_assets l USING tasks t, routines r, assets a WHERE t.id = l.task_id AND r.id = t.routine_id AND a.id = r.asset_id AND l.asset_id = a.home_id;

-- ── The history of every one of them ─────────────────────────────────────────────────
ALTER TABLE auto_services RENAME TO asset_history;
ALTER TABLE asset_history RENAME COLUMN auto_id TO asset_id;
ALTER TABLE asset_history DROP CONSTRAINT auto_services_check;
ALTER INDEX auto_services_auto RENAME TO asset_history_asset;
ALTER INDEX auto_services_contact RENAME TO asset_history_contact;
ALTER TABLE auto_service_routines RENAME TO asset_history_jobs;
ALTER TABLE asset_history_jobs RENAME COLUMN service_id TO history_id;
ALTER TABLE asset_history_jobs DROP CONSTRAINT auto_service_routines_household_id_auto_id_service_id_fkey, DROP COLUMN auto_id,
  ADD FOREIGN KEY (household_id, history_id) REFERENCES asset_history (household_id, id) ON DELETE CASCADE,
  ADD FOREIGN KEY (household_id, routine_id) REFERENCES routines (household_id, id) ON DELETE SET NULL (routine_id);
ALTER TABLE auto_service_parts RENAME TO asset_history_parts;
ALTER TABLE asset_history_parts RENAME COLUMN service_id TO history_id;
ALTER TABLE asset_history_parts DROP CONSTRAINT auto_service_parts_household_id_auto_id_part_id_fkey, DROP CONSTRAINT auto_service_parts_household_id_auto_id_service_id_fkey,
  DROP CONSTRAINT auto_service_parts_service_id_part_id_key, DROP COLUMN auto_id,
  ADD COLUMN place text NOT NULL DEFAULT '' CHECK (length(place) <= 80),
  ADD UNIQUE (history_id, part_id, place),
  ADD FOREIGN KEY (household_id, history_id) REFERENCES asset_history (household_id, id) ON DELETE CASCADE,
  ADD FOREIGN KEY (household_id, part_id) REFERENCES parts (household_id, id) ON DELETE SET NULL (part_id);
-- What it cost: the purchases its tasks have are its own, and these are those that stay when a task goes, or had none.
CREATE TABLE asset_history_purchases (
  id uuid NOT NULL UNIQUE DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households (id),
  history_id uuid NOT NULL,
  purchase_id uuid NOT NULL,
  PRIMARY KEY (history_id, purchase_id),
  FOREIGN KEY (household_id, history_id) REFERENCES asset_history (household_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, purchase_id) REFERENCES purchases (household_id, id) ON DELETE CASCADE
);
CREATE INDEX asset_history_purchases_purchase ON asset_history_purchases (purchase_id);
-- What a car's work cost was typed, whatever its task had bought, and is the sum of its purchases now. So where more was
-- typed than those come to, the rest is a purchase too. Where less was, the purchases are right, and what was typed is noted.
CREATE TEMP TABLE typed ON COMMIT DROP AS
  SELECT h.id, uuidv7() AS purchase_id, h.cost_cents - sum(p.price_cents) AS rest, min(p.category_id::text)::uuid AS category_id
    FROM asset_history h JOIN (SELECT DISTINCT j.history_id, l.purchase_id FROM asset_history_jobs j JOIN task_purchases l ON l.task_id = j.task_id) x
      ON x.history_id = h.id JOIN purchases p ON p.id = x.purchase_id
    WHERE h.cost_cents IS NOT NULL AND p.deleted_at IS NULL AND p.price_cents IS NOT NULL GROUP BY h.id;
INSERT INTO purchases (id, household_id, item, store, purchased_on, price_cents, category_id, notes, created_by)
  SELECT t.purchase_id, h.household_id, left(coalesce((SELECT string_agg(j.name, ', ' ORDER BY j.id) FROM asset_history_jobs j WHERE j.history_id = h.id),
      nullif(h.other, ''), 'Work'), 130) || ': the rest of the cost', h.shop, h.done_on, t.rest, t.category_id,
    'From the cost that was typed for this work.', h.created_by
  FROM typed t JOIN asset_history h ON h.id = t.id WHERE t.rest > 0;
INSERT INTO asset_history_purchases (household_id, history_id, purchase_id)
  SELECT h.household_id, t.id, t.purchase_id FROM typed t JOIN asset_history h ON h.id = t.id WHERE t.rest > 0;
INSERT INTO asset_purchases (household_id, asset_id, purchase_id)
  SELECT h.household_id, h.asset_id, t.purchase_id FROM typed t JOIN asset_history h ON h.id = t.id WHERE t.rest > 0;
UPDATE asset_history h SET notes = concat_ws(E'\n', nullif(h.notes, ''), 'Cost typed before: $' || to_char(h.cost_cents / 100.0, 'FM999999990.00'))
  FROM typed t WHERE t.id = h.id AND t.rest < 0;

-- A line for each thing a finished task was for, where it has none: in the house for what was done in one of its rooms, and
-- not in the house as well where it was for something in it.
CREATE TEMP TABLE lines ON COMMIT DROP AS
  WITH pairs AS (
    SELECT l.task_id, l.asset_id FROM task_assets l UNION SELECT l.task_id, r.home_id FROM task_rooms l JOIN rooms r ON r.id = l.room_id
    -- It used that house's parts, so it was done there, though it is no longer linked to it.
    UNION SELECT x.task_id, x.owner_id FROM task_parts x JOIN assets a ON a.id = x.owner_id
      WHERE NOT EXISTS (SELECT 1 FROM task_assets l WHERE l.task_id = x.task_id) AND NOT EXISTS (SELECT 1 FROM task_rooms l WHERE l.task_id = x.task_id))
  SELECT uuidv7() AS id, p.task_id, p.asset_id FROM pairs p JOIN tasks t ON t.id = p.task_id
    WHERE t.completed_at IS NOT NULL AND t.deleted_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM pairs o JOIN assets a ON a.id = o.asset_id WHERE o.task_id = p.task_id AND a.home_id = p.asset_id)
      AND NOT EXISTS (SELECT 1 FROM asset_history_jobs j JOIN asset_history h ON h.id = j.history_id WHERE j.task_id = p.task_id AND h.asset_id = p.asset_id);
INSERT INTO asset_history (id, household_id, asset_id, done_on, miles_guessed, by_tick, member_id, notes, created_at, created_by)
  SELECT n.id, t.household_id, n.asset_id, (t.completed_at AT TIME ZONE h.time_zone)::date, a.kind = 'auto',
    t.done_notes = '' AND NOT EXISTS (SELECT 1 FROM task_parts x WHERE x.task_id = t.id), t.completed_by, t.done_notes, t.completed_at, t.completed_by
  FROM lines n JOIN tasks t ON t.id = n.task_id JOIN assets a ON a.id = n.asset_id JOIN households h ON h.id = t.household_id;
INSERT INTO asset_history_jobs (household_id, history_id, routine_id, name, task_id)
  SELECT t.household_id, n.id, t.routine_id, t.title, t.id FROM lines n JOIN tasks t ON t.id = n.task_id;
INSERT INTO asset_history_parts (household_id, history_id, part_id, name, place, quantity, taken)
  SELECT x.household_id, n.id, x.part_id, x.name, x.place, x.quantity, x.taken
    FROM task_parts x JOIN LATERAL (SELECT id FROM lines WHERE task_id = x.task_id ORDER BY id LIMIT 1) n ON true;
-- What was noted about one that is for nothing stays with it.
UPDATE tasks t SET notes = concat_ws(E'\n', nullif(t.notes, ''), t.done_notes)
  WHERE t.done_notes <> '' AND NOT EXISTS (SELECT 1 FROM asset_history_jobs j WHERE j.task_id = t.id);
DROP TABLE task_parts;
ALTER TABLE tasks DROP COLUMN done_notes;

-- ── Files, folders and links ─────────────────────────────────────────────────────────
ALTER TABLE folders RENAME COLUMN auto_id TO asset_id;
ALTER TABLE folders RENAME CONSTRAINT folders_auto_id_key TO folders_asset_id_key;
ALTER TABLE folders DROP CONSTRAINT folders_root_check,
  ADD CONSTRAINT folders_root_check CHECK (root IN ('projects', 'purchases', 'trips', 'contacts', 'family', 'health', 'autos', 'house', 'stuff'));
INSERT INTO folders (household_id, root, name) SELECT h.id, x.root, x.name FROM households h, (VALUES ('house', 'House'), ('stuff', 'Stuff')) x(root, name);
UPDATE folders f SET asset_id = f.purchase_id, purchase_id = NULL, name = a.name,
    parent_id = (SELECT r.id FROM folders r WHERE r.household_id = f.household_id AND r.root = m.kind)
  FROM moved m JOIN assets a ON a.id = m.id WHERE m.id = f.purchase_id;

ALTER TABLE document_links RENAME COLUMN auto_id TO asset_id;
ALTER TABLE document_links RENAME COLUMN auto_service_id TO history_id;
ALTER TABLE document_links DROP CONSTRAINT document_links_check, DROP CONSTRAINT document_links_once, ADD COLUMN task_id uuid,
  ADD FOREIGN KEY (household_id, task_id) REFERENCES tasks (household_id, id) ON DELETE CASCADE;
UPDATE document_links l SET asset_id = l.purchase_id, purchase_id = NULL FROM moved m WHERE m.id = l.purchase_id;
ALTER TABLE document_links
  ADD CONSTRAINT document_links_check CHECK (num_nonnulls(project_id, trip_id, purchase_id, member_id, asset_id, routine_id, history_id, room_id, task_id,
    test_id, visit_id, medication_course_id, vision_prescription_id) = 1),
  ADD CONSTRAINT document_links_once UNIQUE NULLS NOT DISTINCT (document_id, project_id, trip_id, purchase_id, member_id, asset_id, routine_id, history_id, room_id, task_id,
    test_id, visit_id, medication_course_id, vision_prescription_id);
CREATE INDEX document_links_task ON document_links (task_id) WHERE task_id IS NOT NULL;
ALTER INDEX document_links_auto RENAME TO document_links_asset;
ALTER INDEX document_links_auto_service RENAME TO document_links_history;
-- A receipt is still the purchase's, and so are the papers a house was bought with.
INSERT INTO document_links (household_id, document_id, purchase_id)
  WITH RECURSIVE f AS (SELECT id, asset_id AS item FROM folders WHERE asset_id IN (SELECT id FROM moved)
    UNION ALL SELECT c.id, f.item FROM folders c JOIN f ON c.parent_id = f.id)
  SELECT d.household_id, d.id, m.purchase_id FROM documents d JOIN moved m ON m.id IN (SELECT f.item FROM f WHERE f.id = d.folder_id
      UNION ALL SELECT l.asset_id FROM document_links l WHERE l.document_id = d.id)
    WHERE d.kind IN ('receipt', 'closing', 'deed') ON CONFLICT DO NOTHING;

ALTER TABLE web_link_items RENAME COLUMN auto_id TO asset_id;
ALTER TABLE web_link_items DROP CONSTRAINT web_link_items_check, DROP CONSTRAINT web_link_items_link_id_project_id_purchase_id_trip_id_auto__key,
  ADD COLUMN task_id uuid, ADD FOREIGN KEY (household_id, task_id) REFERENCES tasks (household_id, id) ON DELETE CASCADE;
UPDATE web_link_items i SET asset_id = i.purchase_id, purchase_id = NULL FROM moved m WHERE m.id = i.purchase_id;
ALTER TABLE web_link_items
  ADD CONSTRAINT web_link_items_check CHECK (num_nonnulls(project_id, purchase_id, trip_id, asset_id, routine_id, task_id) = 1),
  ADD CONSTRAINT web_link_items_once UNIQUE NULLS NOT DISTINCT (link_id, project_id, purchase_id, trip_id, asset_id, routine_id, task_id);
CREATE INDEX web_link_items_task ON web_link_items (task_id) WHERE task_id IS NOT NULL;
ALTER INDEX web_link_items_auto RENAME TO web_link_items_asset;

UPDATE notifications n SET area = 'stuff', link = CASE m.kind WHEN 'house' THEN '/house/' ELSE '/stuff/' END || m.id FROM moved m WHERE n.link = '/purchases/' || m.id;

-- ── The purchases that became something, and what a purchase no longer says ──────────
ALTER TABLE assets DROP COLUMN purchase_id;
DELETE FROM purchases p USING moved m WHERE m.id = p.id;
ALTER TABLE purchases DROP COLUMN home_id, DROP COLUMN room_id, DROP COLUMN location, DROP COLUMN model, DROP COLUMN serial;
ALTER TABLE purchase_categories DROP COLUMN kind;

-- ── Who may: the stuff area is for houses and stuff, and a client that had purchases had both ─
UPDATE mcp_clients SET scopes = array_append(scopes, 'stuff:write') WHERE 'purchases:write' = ANY (scopes);
UPDATE mcp_clients SET scopes = array_append(scopes, 'stuff:read') WHERE 'purchases:read' = ANY (scopes);
CREATE OR REPLACE FUNCTION access_to(area_name text) RETURNS access_level LANGUAGE sql STABLE RETURN (CASE
  WHEN coalesce(current_setting('app.role', true), '') = '' THEN 'none'::access_level
  WHEN area_name = 'settings' THEN CASE WHEN is_person() AND is_owner() THEN 'all'::access_level ELSE 'none'::access_level END
  WHEN area_name <> ALL (ARRAY['tasks', 'projects', 'trips', 'purchases', 'autos', 'stuff', 'shared_contacts', 'documents', 'family', 'health']) THEN 'none'::access_level
  WHEN is_person() OR area_name || ':write' = ANY (string_to_array(current_setting('app.agent_scopes', true), ' ')) THEN 'all'::access_level
  WHEN area_name || ':read' = ANY (string_to_array(current_setting('app.agent_scopes', true), ' ')) THEN 'view'::access_level
  ELSE 'none'::access_level END);
CREATE FUNCTION asset_area(kind text) RETURNS text LANGUAGE sql IMMUTABLE RETURN CASE kind WHEN 'auto' THEN 'autos' ELSE 'stuff' END;
CREATE FUNCTION can_change_asset(asset uuid) RETURNS boolean LANGUAGE sql STABLE
  RETURN EXISTS (SELECT 1 FROM assets a WHERE a.id = asset AND can_change(asset_area(a.kind)));

CREATE POLICY area_read ON assets FOR SELECT USING (in_household(household_id) AND access_to(asset_area(kind)) <> 'none');
CREATE POLICY area_insert ON assets FOR INSERT WITH CHECK (in_household(household_id) AND can_change(asset_area(kind)));
CREATE POLICY area_update ON assets FOR UPDATE USING (in_household(household_id) AND can_change(asset_area(kind)))
  WITH CHECK (in_household(household_id) AND can_change(asset_area(kind)));
CREATE POLICY area_delete ON assets FOR DELETE USING (in_household(household_id) AND can_change(asset_area(kind)));

CREATE POLICY categories_read ON purchase_categories FOR SELECT USING (in_household(household_id) AND (access_to('purchases') <> 'none' OR access_to('stuff') <> 'none'));
CREATE POLICY categories_add ON purchase_categories FOR INSERT WITH CHECK (in_household(household_id) AND can_change('purchases') AND is_owner()
  AND (is_person() OR coalesce((SELECT (h.settings ->> 'agentsMayCreateCategories')::boolean FROM households h WHERE h.id = current_household_id()), false)));
CREATE POLICY categories_change ON purchase_categories FOR UPDATE USING (in_household(household_id) AND can_change('purchases') AND is_owner());

ALTER TABLE asset_purchases ENABLE ROW LEVEL SECURITY;
ALTER TABLE asset_purchases FORCE ROW LEVEL SECURITY;
ALTER TABLE asset_history_purchases ENABLE ROW LEVEL SECURITY;
ALTER TABLE asset_history_purchases FORCE ROW LEVEL SECURITY;
CREATE POLICY system_jobs ON asset_purchases USING (is_system() AND household_id = current_household_id()) WITH CHECK (is_system() AND household_id = current_household_id());
CREATE POLICY system_jobs ON asset_history_purchases USING (is_system() AND household_id = current_household_id()) WITH CHECK (is_system() AND household_id = current_household_id());
DO $$
DECLARE
  r record;
  sees text;
  changes text;
BEGIN
  FOR r IN SELECT * FROM (VALUES
      -- What is one's own, by the column that says whose, and what is part of one of those.
      ('warranties', 'asset_id', NULL), ('routines', 'asset_id', NULL), ('part_kinds', 'asset_id', NULL), ('parts', 'asset_id', NULL),
      ('part_stores', 'asset_id', NULL), ('spec_cards', 'asset_id', NULL), ('spec_lines', 'asset_id', NULL), ('asset_history', 'asset_id', NULL),
      ('auto_readings', 'auto_id', NULL), ('rooms', 'home_id', NULL),
      ('routine_parts', 'routine_id', 'routines'), ('routine_specs', 'routine_id', 'routines'), ('asset_history_jobs', 'history_id', 'asset_history'),
      ('asset_history_parts', 'history_id', 'asset_history'), ('paints', 'room_id', 'rooms'))
      AS t (tbl, col, of) LOOP
    IF r.of IS NULL THEN
      sees := format('EXISTS (SELECT 1 FROM assets a WHERE a.id = %I.%I)', r.tbl, r.col);
      changes := format('can_change_asset(%I)', r.col);
    ELSE
      sees := format('EXISTS (SELECT 1 FROM %I x WHERE x.id = %I.%I)', r.of, r.tbl, r.col);
      changes := format('EXISTS (SELECT 1 FROM %I x WHERE x.id = %I.%I AND can_change_asset(x.%I))', r.of, r.tbl, r.col, CASE r.of WHEN 'rooms' THEN 'home_id' ELSE 'asset_id' END);
    END IF;
    EXECUTE format('CREATE POLICY part_read ON %I FOR SELECT USING (in_household(household_id) AND %s)', r.tbl, sees);
    EXECUTE format('CREATE POLICY part_insert ON %I FOR INSERT WITH CHECK (in_household(household_id) AND %s)', r.tbl, changes);
    EXECUTE format('CREATE POLICY part_update ON %I FOR UPDATE USING (in_household(household_id) AND %s) WITH CHECK (in_household(household_id) AND %s)', r.tbl, changes, changes);
    EXECUTE format('CREATE POLICY part_delete ON %I FOR DELETE USING (in_household(household_id) AND %s)', r.tbl, changes);
  END LOOP;
  FOR r IN SELECT * FROM (VALUES
      ('task_assets', 'tasks', 'task_id', 'assets', 'asset_id', 'can_change(''tasks'')'),
      ('project_assets', 'projects', 'project_id', 'assets', 'asset_id', 'can_change(''projects'')'),
      ('asset_purchases', 'assets', 'asset_id', 'purchases', 'purchase_id', '(can_change(''purchases'') OR can_change_asset(asset_id))'),
      ('asset_history_purchases', 'asset_history', 'history_id', 'purchases', 'purchase_id', 'EXISTS (SELECT 1 FROM asset_history h WHERE h.id = history_id AND can_change_asset(h.asset_id))'))
      AS t (tbl, one, one_id, other, other_id, changes) LOOP
    sees := format('in_household(household_id) AND EXISTS (SELECT 1 FROM %I x WHERE x.id = %I.%I) AND EXISTS (SELECT 1 FROM %I y WHERE y.id = %I.%I)',
      r.one, r.tbl, r.one_id, r.other, r.tbl, r.other_id);
    EXECUTE format('CREATE POLICY link_read ON %I FOR SELECT USING (%s)', r.tbl, sees);
    EXECUTE format('CREATE POLICY link_insert ON %I FOR INSERT WITH CHECK (%s AND %s)', r.tbl, r.changes, sees);
    EXECUTE format('CREATE POLICY link_delete ON %I FOR DELETE USING (%s AND %s)', r.tbl, r.changes, sees);
  END LOOP;
END $$;

-- Who changes an item changes what links are on it. Maintenance is its thing's.
CREATE FUNCTION can_change_linked(i web_link_items) RETURNS boolean LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF i.project_id IS NOT NULL THEN RETURN can_change('projects') AND EXISTS (SELECT 1 FROM projects x WHERE x.id = i.project_id); END IF;
  IF i.trip_id IS NOT NULL THEN RETURN can_change('trips') AND EXISTS (SELECT 1 FROM trips x WHERE x.id = i.trip_id); END IF;
  IF i.purchase_id IS NOT NULL THEN RETURN can_change('purchases') AND EXISTS (SELECT 1 FROM purchases x WHERE x.id = i.purchase_id); END IF;
  IF i.task_id IS NOT NULL THEN RETURN can_change('tasks') AND EXISTS (SELECT 1 FROM tasks x WHERE x.id = i.task_id); END IF;
  IF i.routine_id IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM routines x WHERE x.id = i.routine_id AND can_change_asset(x.asset_id)); END IF;
  RETURN can_change_asset(i.asset_id);
END $$;
CREATE POLICY item_read ON web_link_items FOR SELECT USING (in_household(household_id) AND (
  EXISTS (SELECT 1 FROM projects x WHERE x.id = project_id) OR EXISTS (SELECT 1 FROM purchases x WHERE x.id = purchase_id)
  OR EXISTS (SELECT 1 FROM trips x WHERE x.id = trip_id) OR EXISTS (SELECT 1 FROM assets x WHERE x.id = asset_id)
  OR EXISTS (SELECT 1 FROM routines x WHERE x.id = routine_id) OR EXISTS (SELECT 1 FROM tasks x WHERE x.id = task_id)));
CREATE POLICY item_insert ON web_link_items FOR INSERT WITH CHECK (in_household(household_id) AND can_change_linked(web_link_items) AND can_see_web_link(link_id));
CREATE POLICY item_update ON web_link_items FOR UPDATE USING (in_household(household_id) AND can_change_linked(web_link_items))
  WITH CHECK (in_household(household_id) AND can_change_linked(web_link_items) AND can_see_web_link(link_id));
CREATE POLICY item_delete ON web_link_items FOR DELETE USING (in_household(household_id) AND can_change_linked(web_link_items));

CREATE FUNCTION can_see_folder(parent uuid, project uuid, trip uuid, contact uuid, purchase uuid, person uuid, health_person uuid, asset uuid)
RETURNS boolean LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF access_to('documents') = 'none' THEN RETURN false; END IF;
  -- What its client was granted, and never the folder of a person's papers.
  IF person IS NOT NULL OR (health_person IS NOT NULL AND access_to('health') = 'none') THEN RETURN false; END IF;
  IF parent IS NOT NULL AND NOT EXISTS (SELECT 1 FROM folders x WHERE x.id = parent) THEN RETURN false; END IF;
  -- In steps, so a folder that is no item's looks nothing up.
  IF project IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM projects x WHERE x.id = project); END IF;
  IF trip IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM trips x WHERE x.id = trip); END IF;
  IF contact IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM contacts x WHERE x.id = contact); END IF;
  IF purchase IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM purchases x WHERE x.id = purchase); END IF;
  IF asset IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM assets x WHERE x.id = asset); END IF;
  RETURN true;
END $$;
DO $$
DECLARE
  sees text := 'CASE WHEN is_person() THEN access_to(''documents'') <> ''none''
    ELSE can_see_folder(parent_id, project_id, trip_id, contact_id, purchase_id, member_id, health_member_id, asset_id) END';
BEGIN
  EXECUTE format('CREATE POLICY area_read ON folders FOR SELECT USING (in_household(household_id) AND %s)', sees);
  EXECUTE format('CREATE POLICY area_write_insert ON folders FOR INSERT WITH CHECK (in_household(household_id) AND can_change(''documents'') AND %s)', sees);
  EXECUTE format('CREATE POLICY area_write_update ON folders FOR UPDATE USING (in_household(household_id) AND can_change(''documents'') AND %s)', sees);
  EXECUTE format('CREATE POLICY area_write_delete ON folders FOR DELETE USING (in_household(household_id) AND can_change(''documents'') AND %s)', sees);
END $$;
CREATE OR REPLACE FUNCTION can_see_document_link(l document_links) RETURNS boolean LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM documents d WHERE d.id = l.document_id) THEN RETURN false; END IF;
  IF num_nonnulls(l.test_id, l.visit_id, l.medication_course_id, l.vision_prescription_id) = 1 THEN RETURN access_to('health') <> 'none'; END IF;
  IF access_to('documents') = 'none' THEN RETURN false; END IF;
  IF l.project_id IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM projects x WHERE x.id = l.project_id); END IF;
  IF l.trip_id IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM trips x WHERE x.id = l.trip_id); END IF;
  IF l.purchase_id IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM purchases x WHERE x.id = l.purchase_id); END IF;
  IF l.asset_id IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM assets x WHERE x.id = l.asset_id); END IF;
  IF l.routine_id IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM routines x WHERE x.id = l.routine_id); END IF;
  IF l.history_id IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM asset_history x WHERE x.id = l.history_id); END IF;
  IF l.room_id IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM rooms x WHERE x.id = l.room_id); END IF;
  IF l.task_id IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM tasks x WHERE x.id = l.task_id); END IF;
  -- On a person: an agent never reaches someone's own papers.
  RETURN false;
END $$;
