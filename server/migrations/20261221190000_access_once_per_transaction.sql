-- The policies ask a person's role and what it may do (access_to) for every row they look at. Each answer read two
-- tables, under their own policies, so a page that looked at a few thousand rows spent most of a second asking. Now a
-- transaction reads them once, as it starts, into its own settings, and the questions read those: plain expressions
-- the planner folds into each policy.

-- What the server calls first in each transaction, in place of setting app.scope and the rest itself.
CREATE FUNCTION start_scope(scope text, household text, member text, agent_scopes text) RETURNS void
  LANGUAGE plpgsql AS $$
DECLARE
  r member_role;
  a record;
BEGIN
  PERFORM set_config('app.scope', scope, true), set_config('app.household_id', household, true),
    set_config('app.member_id', member, true), set_config('app.agent_scopes', agent_scopes, true);
  -- Under members' own policy, which these settings now answer. A person who is gone has no role, and no access.
  SELECT m.role INTO r FROM members m WHERE m.id = current_member_id() AND m.deleted_at IS NULL;
  PERFORM set_config('app.role', coalesce(r::text, ''), true);
  -- Every area is set, to none where the role has nothing, so nothing a connection held before can answer.
  FOR a IN SELECT x.area, max(x.level::text) FILTER (WHERE x.role = r) AS level FROM role_access x GROUP BY x.area LOOP
    PERFORM set_config('app_access.' || a.area, coalesce(a.level, 'none'), true);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION current_member_role() RETURNS member_role LANGUAGE sql STABLE
  RETURN nullif(current_setting('app.role', true), '')::member_role;
-- Setting names ignore case: an area is asked for as it is spelt, or answers nothing.
CREATE OR REPLACE FUNCTION access_to(area_name text) RETURNS access_level LANGUAGE sql STABLE
  RETURN CASE
    WHEN area_name IS DISTINCT FROM lower(area_name) THEN 'none'
    WHEN coalesce(current_setting('app.agent_scopes', true), '') = ''
      OR area_name || ':write' = ANY (string_to_array(current_setting('app.agent_scopes', true), ' '))
      THEN coalesce(nullif(current_setting('app_access.' || area_name, true), ''), 'none')::access_level
    WHEN area_name || ':read' = ANY (string_to_array(current_setting('app.agent_scopes', true), ' '))
      THEN CASE coalesce(nullif(current_setting('app_access.' || area_name, true), ''), 'none')
        WHEN 'all' THEN 'view' ELSE coalesce(nullif(current_setting('app_access.' || area_name, true), ''), 'none') END::access_level
    ELSE 'none' END;

-- A file's and a folder's checks ran as one statement each time, which set up every lookup in it whether it was needed
-- or not. Step by step, a check stops at its first answer, and only the lookups on the way run. They answer as they did:
-- a policy reads null as no.
CREATE OR REPLACE FUNCTION can_see_folder(parent uuid, project uuid, trip uuid, contact uuid, purchase uuid, person uuid,
  only_for uuid, health_person uuid) RETURNS boolean LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF access_to('documents') = 'none' THEN RETURN false; END IF;
  IF NOT coalesce(only_for IS NULL OR only_for = current_member_id(), false) THEN RETURN false; END IF;
  IF parent IS NOT NULL AND NOT EXISTS (SELECT 1 FROM folders x WHERE x.id = parent) THEN RETURN false; END IF;
  IF person IS NOT NULL AND NOT is_person() THEN RETURN false; END IF;
  IF health_person IS NOT NULL AND NOT coalesce(can_see_health(health_person, 'person_and_adults'), false) THEN
    RETURN false;
  END IF;
  IF num_nonnulls(project, trip, contact, purchase, person) = 0 THEN RETURN true; END IF;
  IF project IS NOT NULL AND EXISTS (SELECT 1 FROM projects x WHERE x.id = project) THEN RETURN true; END IF;
  IF trip IS NOT NULL AND EXISTS (SELECT 1 FROM trips x WHERE x.id = trip) THEN RETURN true; END IF;
  IF contact IS NOT NULL AND EXISTS (SELECT 1 FROM contacts x WHERE x.id = contact) THEN RETURN true; END IF;
  IF purchase IS NOT NULL AND EXISTS (SELECT 1 FROM purchases x WHERE x.id = purchase) THEN RETURN true; END IF;
  RETURN coalesce(person IS NOT NULL AND (access_to('documents') IN ('all', 'view') OR person = current_member_id()), false);
END $$;

CREATE OR REPLACE FUNCTION can_see_document(creator uuid, folder uuid, identity uuid, health uuid, vis item_visibility)
  RETURNS boolean LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF health IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM health_documents h WHERE h.id = health); END IF;
  IF access_to('documents') = 'none' THEN RETURN false; END IF;
  IF identity IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM identity_documents i WHERE i.id = identity); END IF;
  -- An agent sees a file only where it can see the folder: never in one it can't, whoever added the file.
  IF NOT is_person() AND folder IS NOT NULL AND NOT EXISTS (SELECT 1 FROM folders f WHERE f.id = folder) THEN
    RETURN false;
  END IF;
  IF vis = 'only_me' THEN RETURN coalesce(creator = current_member_id(), false); END IF;
  IF vis = 'adults' AND NOT is_adult() THEN RETURN false; END IF;
  IF access_to('documents') IN ('all', 'view') THEN
    RETURN folder IS NULL OR EXISTS (SELECT 1 FROM folders f WHERE f.id = folder);
  END IF;
  IF creator = current_member_id() THEN RETURN true; END IF;
  RETURN EXISTS (SELECT 1 FROM folders f WHERE f.id = folder AND f.member_id = current_member_id());
END $$;

-- Who may change an important date, or mark it wished, is asked only of a change: a read is answered by the read
-- policy, which already shows every date that this one would.
DROP POLICY dates_write ON contact_dates;
CREATE POLICY dates_insert ON contact_dates FOR INSERT
  WITH CHECK (in_household(household_id) AND can_change_contact(contact_id));
CREATE POLICY dates_update ON contact_dates FOR UPDATE USING (in_household(household_id) AND can_change_contact(contact_id));
CREATE POLICY dates_delete ON contact_dates FOR DELETE USING (in_household(household_id) AND can_change_contact(contact_id));
DROP POLICY wishes_write ON date_wishes;
CREATE POLICY wishes_insert ON date_wishes FOR INSERT WITH CHECK (in_household(household_id)
  AND EXISTS (SELECT 1 FROM contact_dates d WHERE d.id = contact_date_id AND can_change_contact(d.contact_id)));
CREATE POLICY wishes_update ON date_wishes FOR UPDATE USING (in_household(household_id)
  AND EXISTS (SELECT 1 FROM contact_dates d WHERE d.id = contact_date_id AND can_change_contact(d.contact_id)));
CREATE POLICY wishes_delete ON date_wishes FOR DELETE USING (in_household(household_id)
  AND EXISTS (SELECT 1 FROM contact_dates d WHERE d.id = contact_date_id AND can_change_contact(d.contact_id)));

-- The same, for a task, a file's link to an item, and a health file's link to a record.
CREATE OR REPLACE FUNCTION can_see_task(creator uuid, assignee uuid, category uuid, private boolean) RETURNS boolean
  LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF creator = current_member_id() OR assignee = current_member_id() THEN RETURN true; END IF;
  IF private IS NOT false OR access_to('tasks') NOT IN ('all', 'view') THEN RETURN false; END IF;
  RETURN EXISTS (SELECT 1 FROM task_categories c WHERE c.id = category AND c.visibility = 'everyone');
END $$;
CREATE OR REPLACE FUNCTION can_see_document_link(doc uuid, project uuid, trip uuid, purchase uuid, person uuid)
  RETURNS boolean LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF access_to('documents') = 'none' OR NOT EXISTS (SELECT 1 FROM documents d WHERE d.id = doc) THEN RETURN false; END IF;
  IF project IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM projects x WHERE x.id = project); END IF;
  IF trip IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM trips x WHERE x.id = trip); END IF;
  IF purchase IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM purchases x WHERE x.id = purchase); END IF;
  RETURN is_person() AND coalesce(access_to('documents') IN ('all', 'view') OR person = current_member_id(), false);
END $$;
CREATE OR REPLACE FUNCTION health_link_target_seen(test uuid, visit uuid, course uuid, vision uuid) RETURNS boolean
  LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF test IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM health_tests x WHERE x.id = test); END IF;
  IF visit IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM health_visits x WHERE x.id = visit); END IF;
  IF course IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM health_medication_courses x WHERE x.id = course); END IF;
  RETURN EXISTS (SELECT 1 FROM health_vision_prescriptions x WHERE x.id = vision);
END $$;

-- A policy with no FOR clause also answers reads, so every read paid for the write check too, though the read policy
-- beside it already shows every row the write one does. Each such write policy on a table with a read policy becomes
-- one for inserting, one for changing and one for deleting, with the same conditions.
DO $$
DECLARE p record;
BEGIN
  FOR p IN SELECT w.tablename, w.policyname, w.qual, coalesce(w.with_check, w.qual) AS checks FROM pg_policies w
    WHERE w.schemaname = 'public' AND w.cmd = 'ALL' AND w.qual IS NOT NULL
      -- The household's jobs, and sign-in's own, have no read policy beside them to stand for them.
      AND w.policyname <> 'system_jobs' AND w.policyname NOT LIKE '%auth'
      AND EXISTS (SELECT 1 FROM pg_policies r WHERE r.schemaname = 'public' AND r.tablename = w.tablename AND r.cmd = 'SELECT')
  LOOP
    EXECUTE format('DROP POLICY %I ON %I', p.policyname, p.tablename);
    EXECUTE format('CREATE POLICY %I ON %I FOR INSERT WITH CHECK (%s)', p.policyname || '_insert', p.tablename, p.checks);
    EXECUTE format('CREATE POLICY %I ON %I FOR UPDATE USING (%s) WITH CHECK (%s)', p.policyname || '_update', p.tablename,
      p.qual, p.checks);
    EXECUTE format('CREATE POLICY %I ON %I FOR DELETE USING (%s)', p.policyname || '_delete', p.tablename, p.qual);
  END LOOP;
END $$;
