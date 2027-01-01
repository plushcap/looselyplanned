-- Everyone in the household sees and changes everything, but a person's own journal: that is theirs, until they open it.
-- Adult, Teen and Kid go, with each role's access to each area, who may see one item, and who works with whose health.
-- One Owner stays, for settings, backups and adding people. What a client may reach is still chosen area by area.

-- ── What was told apart only by who could see it ─────────────────────────────────────
DROP TRIGGER settle_import_key ON health_tests;
DROP TRIGGER settle_import_key ON health_notes;
DROP TRIGGER settle_accession ON health_tests;
DROP TRIGGER keep_folder_private ON contacts;
DROP TRIGGER guard_trip_delete ON trips;
DROP TRIGGER guard_category_visibility ON task_categories;
DROP FUNCTION settle_import_key(), settle_accession(), keep_folder_private(), guard_trip_delete(), guard_category_visibility();

-- Two imported under one key, for different people to see: the first keeps the key, and the other stays as it is.
-- Its results let go of theirs too, so that importing that day again adds to the one that kept it.
UPDATE health_results r SET import_key = NULL FROM health_tests t WHERE r.test_id = t.id AND r.import_key IS NOT NULL AND t.deleted_at IS NULL
  AND EXISTS (SELECT 1 FROM health_tests o
    WHERE o.household_id = t.household_id AND o.member_id = t.member_id AND o.import_key = t.import_key AND o.deleted_at IS NULL AND o.id < t.id);
UPDATE health_tests t SET import_key = NULL WHERE deleted_at IS NULL AND EXISTS (SELECT 1 FROM health_tests o
  WHERE o.household_id = t.household_id AND o.member_id = t.member_id AND o.import_key = t.import_key AND o.deleted_at IS NULL AND o.id < t.id);
-- A number two draws have stays on the first, and in the notes of the other.
UPDATE health_tests t SET accession_number = NULL,
    notes = left(concat_ws(E'\n\n', 'Accession number: ' || accession_number, nullif(notes, '')), 10000) WHERE deleted_at IS NULL AND EXISTS (SELECT 1 FROM health_tests o
  WHERE o.household_id = t.household_id AND o.member_id = t.member_id AND o.accession_number = t.accession_number AND o.deleted_at IS NULL AND o.id < t.id);
UPDATE health_notes t SET import_key = NULL WHERE deleted_at IS NULL AND EXISTS (SELECT 1 FROM health_notes o
  WHERE o.household_id = t.household_id AND o.member_id = t.member_id AND o.import_key = t.import_key AND o.deleted_at IS NULL AND o.id < t.id);

-- One doctor on a person's care team twice, for different people to see, is there once.
CREATE OR REPLACE FUNCTION merge_care_entries(keep uuid, loser uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE health_care_team k SET
      role = CASE k.role WHEN 'other' THEN l.role ELSE k.role END,
      is_primary = k.is_primary OR l.is_primary,
      from_visit_id = CASE WHEN l.from_visit_id IS NOT NULL THEN k.from_visit_id END,
      started_on = least(k.started_on, l.started_on),
      ended_on = CASE WHEN k.ended_on IS NULL OR l.ended_on IS NULL THEN NULL ELSE greatest(k.ended_on, l.ended_on) END,
      notes = left(concat_ws(E'\n\n', nullif(k.notes, ''), nullif(nullif(l.notes, ''), k.notes)), 10000)
    FROM health_care_team l WHERE k.id = keep AND l.id = loser;
  DELETE FROM health_care_team WHERE id = loser;
END $$;
DO $$
DECLARE
  f record;
BEGIN
  FOR f IN SELECT l.id AS loser, (SELECT k.id FROM health_care_team k WHERE (k.household_id, k.member_id, k.provider_id)
        = (l.household_id, l.member_id, l.provider_id) ORDER BY k.id LIMIT 1) AS keep
      FROM health_care_team l ORDER BY l.id LOOP
    IF f.keep <> f.loser THEN PERFORM merge_care_entries(f.keep, f.loser); END IF;
  END LOOP;
END $$;
CREATE OR REPLACE FUNCTION merge_health_providers(keep uuid, loser uuid) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
  f record;
BEGIN
  FOR f IN SELECT k.id AS k, l.id AS l FROM health_care_team k JOIN health_care_team l ON l.member_id = k.member_id
      WHERE k.provider_id = keep AND l.provider_id = loser LOOP
    PERFORM merge_care_entries(f.k, f.l);
  END LOOP;
  FOR f IN SELECT c.conrelid::regclass AS tbl, a.attname AS col FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey) AND a.attname <> 'household_id'
      WHERE c.contype = 'f' AND c.confrelid = 'health_providers'::regclass LOOP
    EXECUTE format('UPDATE %s SET %I = $1 WHERE %I = $2', f.tbl, f.col, f.col) USING keep, loser;
  END LOOP;
  UPDATE health_providers k SET
      clia_number = coalesce(k.clia_number, l.clia_number),
      active = k.active OR l.active,
      aliases = (SELECT coalesce(array_agg(a ORDER BY n), '{}') FROM (
        SELECT a, min(n) AS n FROM unnest(k.aliases || l.name || l.aliases) WITH ORDINALITY u(a, n)
          WHERE a <> k.name GROUP BY a ORDER BY min(n) LIMIT 50) x),
      notes = left(concat_ws(E'\n\n', nullif(k.notes, ''), nullif(nullif(l.notes, ''), k.notes)), 10000)
    FROM health_providers l WHERE k.id = keep AND l.id = loser;
  UPDATE health_providers SET deleted_at = now() WHERE id = loser;
  RETURN true;
END $$;

-- Two optimal ranges for one biomarker on the same days: the one that was for more people to see stays, as it was the one
-- most of them went by. What the other said is kept in its notes.
DO $$
DECLARE
  t record;
  k uuid;
BEGIN
  FOR t IN SELECT * FROM health_biomarker_targets ORDER BY privacy_rank(visibility), id LOOP
    SELECT o.id INTO k FROM health_biomarker_targets o WHERE o.id <> t.id AND o.member_id = t.member_id AND o.biomarker_id = t.biomarker_id
      AND daterange(o.starts_on, o.ends_on, '[]') && daterange(t.starts_on, t.ends_on, '[]')
      ORDER BY privacy_rank(o.visibility) DESC, o.id DESC LIMIT 1;
    CONTINUE WHEN k IS NULL;
    -- As it is now: what an earlier one left in its notes goes on with them.
    SELECT notes INTO t.notes FROM health_biomarker_targets WHERE id = t.id;
    UPDATE health_biomarker_targets SET notes = left(concat_ws(E'\n\n', nullif(notes, ''), format('Another range from %s%s: %s to %s. %s',
      t.starts_on, coalesce(' to ' || t.ends_on, ''), coalesce(t.optimal_low::text, 'any'), coalesce(t.optimal_high::text, 'any'),
      concat_ws(' ', nullif(t.rationale, ''), nullif(t.notes, '')))), 10000) WHERE id = k;
    DELETE FROM health_biomarker_targets WHERE id = t.id;
  END LOOP;
END $$;

-- Two contacts under one key: the later one gets the next key free.
DO $$
DECLARE
  c record;
  n int;
BEGIN
  FOR c IN SELECT x.id, x.household_id, x.key FROM contacts x WHERE x.deleted_at IS NULL AND EXISTS (SELECT 1 FROM contacts o
      WHERE o.household_id = x.household_id AND o.key = x.key AND o.deleted_at IS NULL
        AND (o.visibility = 'everyone', x.id) > (x.visibility = 'everyone', o.id)) ORDER BY x.id LOOP
    n := 2;
    WHILE EXISTS (SELECT 1 FROM contacts o WHERE o.household_id = c.household_id AND o.key = rtrim(left(c.key, 70), '-') || '-' || n) LOOP n := n + 1; END LOOP;
    UPDATE contacts SET key = rtrim(left(c.key, 70), '-') || '-' || n WHERE id = c.id;
  END LOOP;
END $$;

-- ── The policies and functions that asked ────────────────────────────────────────────
DROP VIEW contact_directory;
DO $$
DECLARE
  p record;
BEGIN
  FOR p IN SELECT tablename, policyname FROM pg_policies WHERE schemaname = 'public' AND policyname <> 'system_jobs'
      AND concat(qual, ' ', with_check) ~ '(visibility|private_to|can_see_(task|document|folder|health|identity)\(|can_change_(contact|health|identity)|current_member_role|is_adult|gives_health|sees_contacts|keeps_contact_lists|may_edit_categories|audience|[^_]role)' LOOP
    EXECUTE format('DROP POLICY %I ON %I', p.policyname, p.tablename);
  END LOOP;
END $$;
DROP FUNCTION can_see_task(uuid, uuid, uuid, boolean), can_see_document(uuid, uuid, uuid, uuid, item_visibility),
  can_see_folder(uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid), can_see_identity(uuid, item_visibility),
  can_change_identity(uuid, item_visibility), can_change_contact(uuid), can_change_health(uuid, item_visibility),
  can_see_health(uuid, item_visibility), privacy_rank(item_visibility), given_health(uuid), gives_health_access(uuid),
  sees_contacts(), keeps_contact_lists(), may_edit_categories();
DROP TRIGGER guard_member_changes ON members;
DROP TRIGGER guard_profile_email ON member_profiles;
DROP FUNCTION guard_member_changes(), guard_profile_email();

-- ── The columns ──────────────────────────────────────────────────────────────────────
ALTER TABLE contacts DROP COLUMN visibility, DROP COLUMN owner_id;
CREATE UNIQUE INDEX contacts_key ON contacts (household_id, key) WHERE deleted_at IS NULL;
ALTER TABLE documents DROP COLUMN visibility;
ALTER TABLE folders DROP COLUMN private_to;
ALTER TABLE identity_documents DROP COLUMN visibility;
ALTER TABLE task_categories DROP COLUMN visibility;
ALTER TABLE tasks DROP COLUMN private;
DO $$
DECLARE
  t text;
BEGIN
  FOR t IN SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'visibility' AND table_name LIKE 'health\_%' LOOP
    EXECUTE format('ALTER TABLE %I DROP COLUMN visibility', t);
  END LOOP;
END $$;
ALTER TABLE health_care_team ADD CONSTRAINT health_care_team_doctor UNIQUE (household_id, member_id, provider_id);
ALTER TABLE health_biomarker_targets ADD CONSTRAINT health_biomarker_targets_one_at_a_time
  EXCLUDE USING gist (member_id WITH =, biomarker_id WITH =, daterange(starts_on, ends_on, '[]') WITH &&);
CREATE UNIQUE INDEX health_tests_accession ON health_tests (household_id, member_id, accession_number)
  WHERE accession_number IS NOT NULL AND deleted_at IS NULL;
CREATE UNIQUE INDEX health_tests_import_key ON health_tests (household_id, member_id, import_key)
  WHERE import_key IS NOT NULL AND deleted_at IS NULL;
CREATE UNIQUE INDEX health_notes_import_key ON health_notes (household_id, member_id, import_key)
  WHERE import_key IS NOT NULL AND deleted_at IS NULL;
-- Closed for everyone: one the adults could see was never opened to the whole family.
ALTER TABLE journals DROP COLUMN visibility, ADD COLUMN is_open boolean NOT NULL DEFAULT false;
DROP TYPE item_visibility;

-- ── Two roles ────────────────────────────────────────────────────────────────────────
-- A connection an assistant has keeps what it could reach, and gains nothing: it loses each area its person didn't have whole,
-- and ends where that person could have no assistant. What an area opens to now is given again, knowing what it is.
UPDATE mcp_clients c SET revoked_at = now() FROM agents a JOIN members m ON m.id = a.member_id
    JOIN role_access r ON r.household_id = m.household_id AND r.role = m.role AND r.area = 'agent'
  WHERE a.id = c.agent_id AND r.level = 'none' AND c.revoked_at IS NULL;
UPDATE mcp_clients c SET scopes = ARRAY(SELECT s FROM unnest(c.scopes) WITH ORDINALITY u(s, n) WHERE NOT EXISTS (SELECT 1 FROM role_access r
      WHERE r.household_id = m.household_id AND r.role = m.role AND r.area = split_part(s, ':', 1)
        AND r.level <> 'all' AND NOT (r.level = 'view' AND s LIKE '%:read')) ORDER BY n)
  FROM agents a JOIN members m ON m.id = a.member_id WHERE a.id = c.agent_id;
DROP TABLE member_health_access, role_access;
DROP FUNCTION is_adult(), current_member_role();
DROP INDEX members_one_owner;
ALTER TYPE member_role RENAME TO old_member_role;
CREATE TYPE member_role AS ENUM ('owner', 'member');
ALTER TABLE members ALTER COLUMN role TYPE member_role USING CASE role::text WHEN 'owner' THEN 'owner' ELSE 'member' END::member_role;
DROP TYPE old_member_role;
CREATE UNIQUE INDEX members_one_owner ON members (household_id) WHERE role = 'owner' AND deleted_at IS NULL;
UPDATE households SET settings = settings - 'categoryEditors' - 'agentsAskBeforeSharing';
-- A PIN is too short a key to everything the family has, now that everyone sees it. Someone who had only that is invited.
UPDATE sessions SET revoked_at = now() WHERE method = 'pin' AND revoked_at IS NULL;
DELETE FROM push_subscriptions WHERE session_id IN (SELECT id FROM sessions WHERE method = 'pin');
DELETE FROM sessions WHERE method = 'pin';
ALTER TABLE sessions DROP COLUMN device_id, DROP CONSTRAINT sessions_method_check,
  ADD CONSTRAINT sessions_method_check CHECK (method IN ('password', 'passkey', 'invite'));
DROP TABLE approved_devices;
ALTER TABLE credentials DROP COLUMN pin_hash;
DELETE FROM credentials WHERE username IS NULL AND NOT had_password;

CREATE OR REPLACE FUNCTION start_scope(scope text, household text, member text, agent_scopes text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('app.scope', scope, true), set_config('app.household_id', household, true),
    set_config('app.member_id', member, true), set_config('app.agent_scopes', agent_scopes, true);
  -- Under members' own policy, which these settings now answer. A person who is gone has no role, and no access.
  PERFORM set_config('app.role', coalesce((SELECT m.role::text FROM members m
    WHERE m.id = current_member_id() AND m.deleted_at IS NULL), ''), true);
END $$;
CREATE FUNCTION is_owner() RETURNS boolean LANGUAGE sql STABLE RETURN coalesce(current_setting('app.role', true), '') = 'owner';
-- A person reaches every area, and only the Owner the settings. Their agent reaches what they granted its client.
CREATE OR REPLACE FUNCTION access_to(area_name text) RETURNS access_level LANGUAGE sql STABLE RETURN (CASE
  WHEN coalesce(current_setting('app.role', true), '') = '' THEN 'none'::access_level
  WHEN area_name = 'settings' THEN CASE WHEN is_person() AND is_owner() THEN 'all'::access_level ELSE 'none'::access_level END
  WHEN area_name <> ALL (ARRAY['tasks', 'projects', 'trips', 'purchases', 'autos', 'shared_contacts', 'documents', 'family', 'health']) THEN 'none'::access_level
  WHEN is_person() OR area_name || ':write' = ANY (string_to_array(current_setting('app.agent_scopes', true), ' ')) THEN 'all'::access_level
  WHEN area_name || ':read' = ANY (string_to_array(current_setting('app.agent_scopes', true), ' ')) THEN 'view'::access_level
  ELSE 'none'::access_level END);
CREATE OR REPLACE FUNCTION can_change(area_name text) RETURNS boolean LANGUAGE sql STABLE RETURN access_to(area_name) = 'all';

-- A client that could reach private contacts alone was given those only, and now reaches no contacts.
UPDATE mcp_clients SET scopes = array_remove(array_remove(scopes, 'private_contacts:read'), 'private_contacts:write')
  WHERE scopes && ARRAY['private_contacts:read', 'private_contacts:write'];

-- What was asked before was asked of other people, about what fewer could see: the agents ask again.
WITH ended AS (UPDATE approvals SET status = 'expired' WHERE status = 'pending' RETURNING agent_activity_id)
UPDATE agent_activity SET outcome = 'expired' WHERE id IN (SELECT agent_activity_id FROM ended);
ALTER TABLE approvals DROP COLUMN audience;
CREATE POLICY approvals_read ON approvals FOR SELECT USING (in_household(household_id) AND for_member_id = current_member_id());
CREATE POLICY approvals_decide ON approvals FOR UPDATE USING (in_household(household_id) AND is_person() AND for_member_id = current_member_id());
CREATE POLICY activity_decide ON agent_activity FOR UPDATE USING (in_household(household_id) AND is_person() AND member_id = current_member_id());

-- ── Who sees and changes what ────────────────────────────────────────────────────────
CREATE POLICY members_insert ON members FOR INSERT WITH CHECK (in_household(household_id) AND role = 'member' AND can_change('settings'));
CREATE FUNCTION guard_member_changes() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_scope() = 'member' AND ((NEW.role, NEW.household_id) IS DISTINCT FROM (OLD.role, OLD.household_id)
     OR (NEW.deleted_at IS DISTINCT FROM OLD.deleted_at AND (OLD.role = 'owner' OR NOT can_change('settings')))) THEN
    RAISE EXCEPTION 'only the owner removes people' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_member_changes BEFORE UPDATE ON members FOR EACH ROW EXECUTE FUNCTION guard_member_changes();
-- Invitations and news go to an email address, so only its person and the Owner change one.
CREATE FUNCTION guard_profile_email() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  whose uuid := coalesce(NEW.member_id, OLD.member_id);
  moved boolean := TG_OP = 'UPDATE' AND NEW.member_id IS DISTINCT FROM OLD.member_id;
  was text := CASE TG_OP WHEN 'INSERT' THEN (SELECT email FROM member_profiles WHERE member_id = NEW.member_id) ELSE OLD.email END;
  changed boolean := NEW.email IS DISTINCT FROM was AND NOT (TG_OP = 'INSERT' AND NEW.email IS NULL);
BEGIN
  IF current_scope() = 'member' AND (moved OR (changed
     AND NOT (is_person() AND (whose = current_member_id() OR can_change('settings'))))) THEN
    RAISE EXCEPTION 'this email address is not theirs to change' USING ERRCODE = '42501';
  END IF;
  RETURN coalesce(NEW, OLD);
END $$;
CREATE TRIGGER guard_profile_email BEFORE INSERT OR UPDATE OR DELETE ON member_profiles FOR EACH ROW EXECUTE FUNCTION guard_profile_email();

CREATE POLICY categories_add ON task_categories FOR INSERT WITH CHECK (in_household(household_id) AND can_change('tasks')
  AND (is_person() OR coalesce((SELECT (h.settings ->> 'agentsMayCreateCategories')::boolean FROM households h WHERE h.id = current_household_id()), false)));
CREATE POLICY categories_change ON task_categories FOR UPDATE USING (in_household(household_id) AND can_change('tasks'));
CREATE POLICY categories_add ON purchase_categories FOR INSERT WITH CHECK (in_household(household_id) AND can_change('purchases') AND is_owner()
  AND (is_person() OR coalesce((SELECT (h.settings ->> 'agentsMayCreateCategories')::boolean FROM households h WHERE h.id = current_household_id()), false)));
CREATE POLICY categories_change ON purchase_categories FOR UPDATE USING (in_household(household_id) AND can_change('purchases') AND is_owner());

-- What an agent sees of these, as a person sees them all: the policies ask only of agents, so a person's lists call nothing
-- for each row. PL/pgSQL, as the policies of these tables read one another.
CREATE FUNCTION can_see_folder(parent uuid, project uuid, trip uuid, contact uuid, purchase uuid, person uuid, health_person uuid, auto uuid)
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
  IF auto IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM autos x WHERE x.id = auto); END IF;
  RETURN true;
END $$;
CREATE FUNCTION can_see_document(folder uuid, identity uuid, health uuid) RETURNS boolean LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF health IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM health_documents h WHERE h.id = health); END IF;
  IF access_to('documents') = 'none' THEN RETURN false; END IF;
  IF identity IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM identity_documents i WHERE i.id = identity); END IF;
  RETURN folder IS NULL OR EXISTS (SELECT 1 FROM folders f WHERE f.id = folder);
END $$;
DO $$
DECLARE
  sees_file text := 'can_see_document(folder_id, identity_document_id, health_document_id)';
  sees_folder text := '(CASE WHEN is_person() THEN access_to(''documents'') <> ''none''
    ELSE can_see_folder(parent_id, project_id, trip_id, contact_id, purchase_id, member_id, health_member_id, auto_id) END)';
  r record;
  w text;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('tasks', 'access_to(''tasks'') <> ''none''', 'can_change(''tasks'')'),
    ('contacts', 'access_to(''shared_contacts'') <> ''none''', 'can_change(''shared_contacts'')'),
    ('contact_households', 'access_to(''shared_contacts'') <> ''none''', 'can_change(''shared_contacts'')'),
    ('contact_relationship_types', 'access_to(''shared_contacts'') <> ''none''', 'can_change(''shared_contacts'')'),
    ('contact_tags', 'access_to(''shared_contacts'') <> ''none''', 'can_change(''shared_contacts'')'),
    ('contact_methods', 'access_to(''shared_contacts'') <> ''none''', 'can_change(''shared_contacts'')'),
    ('contact_addresses', 'access_to(''shared_contacts'') <> ''none''', 'can_change(''shared_contacts'')'),
    ('contact_notes', 'access_to(''shared_contacts'') <> ''none''', 'can_change(''shared_contacts'')'),
    ('contact_employment', 'access_to(''shared_contacts'') <> ''none''', 'can_change(''shared_contacts'')'),
    ('contact_relationships', 'access_to(''shared_contacts'') <> ''none''', 'can_change(''shared_contacts'')'),
    ('contact_dates', 'access_to(''shared_contacts'') <> ''none''', 'can_change(''shared_contacts'')'),
    ('date_wishes', 'access_to(''shared_contacts'') <> ''none''', 'can_change(''shared_contacts'')'),
    ('identity_documents', 'access_to(''family'') <> ''none''', 'can_change(''family'')'),
    ('member_profiles', 'access_to(''family'') <> ''none''', 'can_change(''family'')'),
    ('folders', sees_folder, 'can_change(''documents'') AND ' || sees_folder),
    ('documents', sees_file, format('CASE WHEN health_document_id IS NOT NULL THEN can_change(''health'')
      WHEN identity_document_id IS NOT NULL THEN can_change(''family'') ELSE can_change(''documents'') END AND %s', sees_file)),
    ('health_document_links', NULL, 'can_change(''health'') AND health_link_target_seen(test_id, visit_id, medication_course_id, vision_prescription_id)'),
    ('health_deleted_import_keys', 'access_to(''health'') <> ''none''', NULL)
  ) x(tbl, sees, changes)
  UNION ALL SELECT t, 'access_to(''health'') <> ''none''', 'can_change(''health'')' FROM unnest(ARRAY['health_biomarker_targets', 'health_care_team',
    'health_conditions', 'health_documents', 'health_exercises', 'health_insurance', 'health_medication_courses', 'health_notes', 'health_readings',
    'health_results', 'health_tests', 'health_vision_prescriptions', 'health_visits', 'health_workout_exercises', 'health_workouts']) t
  LOOP
    FOR w IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = r.tbl AND permissive = 'PERMISSIVE'
        AND policyname <> 'system_jobs' AND (r.changes IS NOT NULL AND cmd <> 'SELECT' OR r.sees IS NOT NULL AND cmd = 'SELECT') LOOP
      EXECUTE format('DROP POLICY %I ON %I', w, r.tbl);
    END LOOP;
    IF r.sees IS NOT NULL THEN
      EXECUTE format('CREATE POLICY area_read ON %I FOR SELECT USING (in_household(household_id) AND %s)', r.tbl, r.sees);
    END IF;
    IF r.changes IS NOT NULL THEN
      EXECUTE format('CREATE POLICY area_write_insert ON %I FOR INSERT WITH CHECK (in_household(household_id) AND %s)', r.tbl, r.changes);
      EXECUTE format('CREATE POLICY area_write_update ON %I FOR UPDATE USING (in_household(household_id) AND %s)', r.tbl, r.changes);
      EXECUTE format('CREATE POLICY area_write_delete ON %I FOR DELETE USING (in_household(household_id) AND %s)', r.tbl, r.changes);
    END IF;
  END LOOP;
END $$;
-- The household's catalogues of health: whoever may change Health keeps them.
DROP POLICY change ON health_providers;
DROP POLICY remove ON health_providers;
CREATE POLICY change ON health_providers FOR UPDATE USING (in_household(household_id) AND can_change('health'))
  WITH CHECK (in_household(household_id) AND can_change('health') AND (contact_id IS NULL OR EXISTS (SELECT 1 FROM contacts c WHERE c.id = contact_id)));
CREATE POLICY remove ON health_providers FOR DELETE USING (in_household(household_id) AND can_change('health'));
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['health_loinc', 'health_biomarkers', 'health_medications', 'health_medication_ingredients'] LOOP
    EXECUTE format('ALTER POLICY write_insert ON %I WITH CHECK (in_household(household_id) AND can_change(''health''))', t);
    EXECUTE format('ALTER POLICY write_update ON %I USING (in_household(household_id) AND can_change(''health''))
      WITH CHECK (in_household(household_id) AND can_change(''health''))', t);
    EXECUTE format('ALTER POLICY write_delete ON %I USING (in_household(household_id) AND can_change(''health''))', t);
  END LOOP;
END $$;
DROP FUNCTION keeps_health_lists();
-- A file put on a contact is one whoever does it sees.
DO $$
DECLARE
  w text := 'in_household(household_id) AND can_change(''shared_contacts'')
    AND (document_id IS NULL OR EXISTS (SELECT 1 FROM documents d WHERE d.id = document_id AND d.deleted_at IS NULL))';
BEGIN
  EXECUTE format('CREATE POLICY write_insert ON contact_documents FOR INSERT WITH CHECK (%s)', w);
  EXECUTE format('CREATE POLICY write_update ON contact_documents FOR UPDATE USING (%s)', w);
  EXECUTE format('CREATE POLICY write_delete ON contact_documents FOR DELETE USING (%s)', w);
END $$;

-- ── The journal ──────────────────────────────────────────────────────────────────────
-- Its person's, and everyone's in the household once they open it. Nobody's agent reads another person's, open or not.
-- What is only for them (just_me) stays so either way, as the policies of its tables say.
CREATE POLICY read ON journals FOR SELECT USING (in_household(household_id) AND access_to('health') <> 'none'
  AND (member_id = current_member_id() OR (is_open AND is_person())));

CREATE VIEW contact_directory WITH (security_invoker = true) AS
  SELECT c.id, c.key, c.display_name, c.kind, c.tags, c.is_favorite, c.nickname, c.photo_key IS NOT NULL AS has_photo,
    (SELECT o.display_name FROM contact_employment e JOIN contacts o ON o.id = e.organization_id AND o.deleted_at IS NULL
      WHERE e.contact_id = c.id AND e.is_current ORDER BY e.created_at LIMIT 1) AS employer,
    (SELECT nullif(e.job_title, '') FROM contact_employment e
      WHERE e.contact_id = c.id AND e.is_current AND e.job_title <> '' ORDER BY e.created_at LIMIT 1) AS job_title,
    (SELECT m.value FROM contact_methods m WHERE m.contact_id = c.id AND m.kind = 'phone'
      ORDER BY m.is_primary DESC, m.sort_order, m.created_at LIMIT 1) AS phone,
    (SELECT m.value FROM contact_methods m WHERE m.contact_id = c.id AND m.kind = 'email'
      ORDER BY m.is_primary DESC, m.sort_order, m.created_at LIMIT 1) AS email,
    (SELECT nullif(a.city, '') FROM contact_addresses a WHERE a.contact_id = c.id AND a.city <> ''
      ORDER BY a.is_primary DESC, a.created_at LIMIT 1) AS city,
    h.name AS household,
    (SELECT count(*) FROM contact_methods m WHERE m.contact_id = c.id)::int AS method_count,
    (SELECT m.value FROM contact_methods m WHERE m.contact_id = c.id AND m.kind = 'url'
      ORDER BY m.is_primary DESC, m.sort_order, m.created_at LIMIT 1) AS website,
    (SELECT m.value FROM contact_methods m WHERE m.contact_id = c.id AND m.kind = 'booking'
      ORDER BY m.is_primary DESC, m.sort_order, m.created_at LIMIT 1) AS booking
  FROM contacts c LEFT JOIN contact_households h ON h.id = c.contact_household_id
  WHERE c.deleted_at IS NULL AND c.status = 'active';
GRANT SELECT ON contact_directory TO lp_app;
