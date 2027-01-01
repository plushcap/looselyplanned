-- A video or a page is kept once, and can be on many things: a project, a purchase (a house is one), a trip, a car or
-- a piece of routine maintenance. What it is, and what it is on, are two tables.
CREATE TABLE web_link_items (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  link_id uuid NOT NULL,
  project_id uuid, purchase_id uuid, trip_id uuid, auto_id uuid, routine_id uuid,
  UNIQUE (household_id, id),
  CHECK (num_nonnulls(project_id, purchase_id, trip_id, auto_id, routine_id) = 1),
  UNIQUE NULLS NOT DISTINCT (link_id, project_id, purchase_id, trip_id, auto_id, routine_id),
  -- Not deleted along with its link: a link goes only once it is on nothing.
  FOREIGN KEY (household_id, link_id) REFERENCES web_links (household_id, id),
  FOREIGN KEY (household_id, project_id) REFERENCES projects (household_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, purchase_id) REFERENCES purchases (household_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, trip_id) REFERENCES trips (household_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, auto_id) REFERENCES autos (household_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, routine_id) REFERENCES routines (household_id, id) ON DELETE CASCADE
);
CREATE INDEX web_link_items_project ON web_link_items (project_id) WHERE project_id IS NOT NULL;
CREATE INDEX web_link_items_purchase ON web_link_items (purchase_id) WHERE purchase_id IS NOT NULL;
CREATE INDEX web_link_items_trip ON web_link_items (trip_id) WHERE trip_id IS NOT NULL;
CREATE INDEX web_link_items_auto ON web_link_items (auto_id) WHERE auto_id IS NOT NULL;
CREATE INDEX web_link_items_routine ON web_link_items (routine_id) WHERE routine_id IS NOT NULL;

-- Those there are, each page with the same title once. They show in the order they were added, which is that of the
-- ids: made here in the order each list had.
INSERT INTO web_link_items (household_id, link_id, project_id, purchase_id, routine_id)
  SELECT household_id, first, project_id, purchase_id, routine_id FROM (
    SELECT l.household_id, first_value(l.id) OVER (PARTITION BY l.household_id, l.url, l.title ORDER BY l.id) AS first,
      l.project_id, l.purchase_id, l.routine_id, l.position, l.id FROM web_links l) x
  ORDER BY position, id
  ON CONFLICT DO NOTHING;
DROP POLICY part_read ON web_links;
DROP POLICY part_insert ON web_links;
DROP POLICY part_update ON web_links;
DROP POLICY part_delete ON web_links;
DELETE FROM web_links l WHERE NOT EXISTS (SELECT 1 FROM web_link_items i WHERE i.link_id = l.id);
ALTER TABLE web_links DROP COLUMN project_id, DROP COLUMN purchase_id, DROP COLUMN routine_id, DROP COLUMN position;

-- ── Who sees what ─────────────────────────────────────────────────────────────────────
-- A link shows to whoever sees something it is on. One that is on nothing shows to nobody, and is written, changed for
-- all it is on or deleted only by the server, once it has checked that.
CREATE POLICY link_read ON web_links FOR SELECT USING (in_household(household_id)
  AND EXISTS (SELECT 1 FROM web_link_items i WHERE i.link_id = web_links.id));
-- PL/pgSQL, as each table's policy reads the other.
CREATE FUNCTION can_see_web_link(link uuid) RETURNS boolean LANGUAGE plpgsql STABLE AS $$
BEGIN
  RETURN EXISTS (SELECT 1 FROM web_links l WHERE l.id = link);
END $$;
ALTER TABLE web_link_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE web_link_items FORCE ROW LEVEL SECURITY;
CREATE POLICY system_jobs ON web_link_items USING (is_system() AND household_id = current_household_id())
  WITH CHECK (is_system() AND household_id = current_household_id());
DO $$
DECLARE
  seen text := '(EXISTS (SELECT 1 FROM projects x WHERE x.id = project_id)
    OR EXISTS (SELECT 1 FROM purchases x WHERE x.id = purchase_id)
    OR EXISTS (SELECT 1 FROM trips x WHERE x.id = trip_id)
    OR EXISTS (SELECT 1 FROM autos x WHERE x.id = auto_id)
    OR EXISTS (SELECT 1 FROM routines x WHERE x.id = routine_id))';
  mine text := '(access_to(''projects'') = ''all'' AND can_change(''projects'') AND EXISTS (SELECT 1 FROM projects x WHERE x.id = project_id)
    OR access_to(''trips'') = ''all'' AND can_change(''trips'') AND EXISTS (SELECT 1 FROM trips x WHERE x.id = trip_id)
    OR access_to(''purchases'') = ''all'' AND can_change(''purchases'') AND (EXISTS (SELECT 1 FROM purchases x WHERE x.id = purchase_id)
      OR EXISTS (SELECT 1 FROM routines x WHERE x.id = routine_id AND x.purchase_id IS NOT NULL))
    OR access_to(''autos'') = ''all'' AND can_change(''autos'') AND (EXISTS (SELECT 1 FROM autos x WHERE x.id = auto_id)
      OR EXISTS (SELECT 1 FROM routines x WHERE x.id = routine_id AND x.auto_id IS NOT NULL)))';
BEGIN
  EXECUTE format('CREATE POLICY item_read ON web_link_items FOR SELECT USING (in_household(household_id) AND %s)', seen);
  -- Or the id of a link on something hidden would be enough to read it.
  EXECUTE format('CREATE POLICY item_insert ON web_link_items FOR INSERT WITH CHECK (in_household(household_id) AND %s AND can_see_web_link(link_id))', mine);
  EXECUTE format('CREATE POLICY item_update ON web_link_items FOR UPDATE USING (in_household(household_id) AND %s) WITH CHECK (in_household(household_id) AND %s AND can_see_web_link(link_id))', mine, mine);
  EXECUTE format('CREATE POLICY item_delete ON web_link_items FOR DELETE USING (in_household(household_id) AND %s)', mine);
END $$;

-- What an assistant asked for before can hold a whole list of links, which a change of these no longer takes: it asks again.
WITH ended AS (UPDATE approvals SET status = 'expired' WHERE status = 'pending'
  AND operation IN ('projects.update', 'purchases.update', 'autos.update_routine', 'house.update_routine') RETURNING agent_activity_id)
UPDATE agent_activity SET outcome = 'expired' WHERE id IN (SELECT agent_activity_id FROM ended);
