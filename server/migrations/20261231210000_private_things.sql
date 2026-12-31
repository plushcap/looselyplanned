-- What is private shows no sign of itself, and what comes from it is as private as it is.

-- Two records seen by different people may name the same doctor, day or key: refusing the second would tell its writer
-- about the first. This puts who sees one in order, the fewest first.
CREATE FUNCTION privacy_rank(vis item_visibility) RETURNS integer LANGUAGE sql IMMUTABLE
  RETURN CASE vis WHEN 'only_me' THEN 1 WHEN 'adults' THEN 2 WHEN 'person_and_adults' THEN 3 ELSE 4 END;

ALTER TABLE health_care_team DROP CONSTRAINT health_care_team_household_id_member_id_provider_id_key;
CREATE UNIQUE INDEX health_care_team_doctor
  ON health_care_team (household_id, member_id, provider_id, visibility);
ALTER TABLE health_biomarker_targets DROP CONSTRAINT health_biomarker_targets_member_id_biomarker_id_daterange_excl;
ALTER TABLE health_biomarker_targets ADD CONSTRAINT health_biomarker_targets_one_at_a_time EXCLUDE USING gist
  (member_id WITH =, biomarker_id WITH =, visibility WITH =, daterange(starts_on, ends_on, '[]') WITH &&);
DROP INDEX health_tests_accession;
CREATE UNIQUE INDEX health_tests_accession ON health_tests (household_id, member_id, accession_number, visibility)
  WHERE accession_number IS NOT NULL AND deleted_at IS NULL;
DROP INDEX health_tests_import_key;
CREATE UNIQUE INDEX health_tests_import_key ON health_tests (household_id, member_id, import_key, visibility)
  WHERE import_key IS NOT NULL AND deleted_at IS NULL;
DROP INDEX health_notes_import_key;
CREATE UNIQUE INDEX health_notes_import_key ON health_notes (household_id, member_id, import_key, visibility)
  WHERE import_key IS NOT NULL AND deleted_at IS NULL;
-- An import looks a key up among the deleted ones too.
CREATE INDEX health_tests_import_lookup ON health_tests (member_id, import_key) WHERE import_key IS NOT NULL;
CREATE INDEX health_notes_import_lookup ON health_notes (member_id, import_key) WHERE import_key IS NOT NULL;
-- A record that is made more or less private may meet another with its key or number there. That never keeps it from
-- changing: the one already there keeps it, and it goes on without.
CREATE FUNCTION settle_import_key() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  taken boolean;
BEGIN
  EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I WHERE household_id = $1 AND member_id = $2 AND import_key = $3
    AND id <> $4 AND visibility = $5 AND deleted_at IS NULL)', TG_TABLE_NAME) INTO taken
    USING NEW.household_id, NEW.member_id, NEW.import_key, NEW.id, NEW.visibility;
  IF taken THEN NEW.import_key := NULL; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER settle_import_key BEFORE UPDATE OF visibility ON health_tests FOR EACH ROW
  WHEN (NEW.import_key IS NOT NULL AND NEW.deleted_at IS NULL AND NEW.visibility <> OLD.visibility)
  EXECUTE FUNCTION settle_import_key();
CREATE TRIGGER settle_import_key BEFORE UPDATE OF visibility ON health_notes FOR EACH ROW
  WHEN (NEW.import_key IS NOT NULL AND NEW.deleted_at IS NULL AND NEW.visibility <> OLD.visibility)
  EXECUTE FUNCTION settle_import_key();
CREATE FUNCTION settle_accession() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM health_tests t WHERE t.household_id = NEW.household_id AND t.member_id = NEW.member_id
      AND t.accession_number = NEW.accession_number AND t.id <> NEW.id AND t.deleted_at IS NULL
      AND t.visibility = NEW.visibility) THEN
    NEW.accession_number := NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER settle_accession BEFORE UPDATE OF visibility ON health_tests FOR EACH ROW
  WHEN (NEW.accession_number IS NOT NULL AND NEW.deleted_at IS NULL AND NEW.visibility <> OLD.visibility)
  EXECUTE FUNCTION settle_accession();
-- A result shows as its draw does, so its key is its draw's.
DROP INDEX health_results_import_key;
CREATE UNIQUE INDEX health_results_import_key ON health_results (household_id, member_id, import_key, test_id)
  WHERE import_key IS NOT NULL;

-- The keys of imported records that are gone, with who could see each: only they are told it was deleted. A result's
-- draw says that for as long as there is one. Draws and notes are kept here too once they are deleted for good.
ALTER TABLE health_deleted_import_keys
  ADD COLUMN kind text NOT NULL DEFAULT 'result' CHECK (kind IN ('test', 'result', 'note')),
  ADD COLUMN visibility item_visibility NOT NULL DEFAULT 'person_and_adults',
  ADD COLUMN test_id uuid,
  ADD FOREIGN KEY (household_id, member_id, test_id) REFERENCES health_tests (household_id, member_id, id)
    ON DELETE SET NULL (test_id);
CREATE INDEX health_deleted_import_keys_test ON health_deleted_import_keys (test_id) WHERE test_id IS NOT NULL;
ALTER TABLE health_deleted_import_keys ALTER COLUMN kind DROP DEFAULT, ALTER COLUMN visibility DROP DEFAULT;
ALTER TABLE health_deleted_import_keys DROP CONSTRAINT health_deleted_import_keys_household_id_member_id_import_ke_key;
CREATE INDEX health_deleted_import_keys_key ON health_deleted_import_keys (household_id, member_id, kind, import_key);
CREATE POLICY read ON health_deleted_import_keys FOR SELECT USING (in_household(household_id)
  AND CASE WHEN test_id IS NULL THEN can_see_health(member_id, visibility)
    ELSE EXISTS (SELECT 1 FROM health_tests t WHERE t.id = test_id) END);

-- Every record a Coralbase import brought, by the id it came with, so one deleted here never comes back with the next.
CREATE TABLE health_imported_records (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  record_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  UNIQUE (household_id, record_id)
);
ALTER TABLE health_imported_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE health_imported_records FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON health_imported_records USING (is_system() AND household_id = current_household_id())
  WITH CHECK (is_system() AND household_id = current_household_id());
-- Everything here now counts: what was typed in by hand is in no export, so it does no harm.
INSERT INTO health_imported_records (household_id, record_id)
  SELECT household_id, id FROM health_tests UNION ALL SELECT household_id, id FROM health_results
  UNION ALL SELECT household_id, id FROM health_biomarker_targets UNION ALL SELECT household_id, id FROM health_medication_courses
  UNION ALL SELECT household_id, id FROM health_vision_prescriptions UNION ALL SELECT household_id, id FROM health_notes
  UNION ALL SELECT household_id, id FROM health_documents;

-- The visit that brought a doctor onto someone's care team, so hiding the visit hides the doctor.
ALTER TABLE health_care_team ADD COLUMN from_visit_id uuid,
  ADD FOREIGN KEY (household_id, member_id, from_visit_id) REFERENCES health_visits (household_id, member_id, id)
    ON DELETE SET NULL (from_visit_id);
CREATE INDEX health_care_team_from_visit ON health_care_team (from_visit_id) WHERE from_visit_id IS NOT NULL;
-- One made in the same moment as its visit came from it.
UPDATE health_care_team t SET from_visit_id = v.id FROM health_visits v
  WHERE v.household_id = t.household_id AND v.member_id = t.member_id AND v.provider_id = t.provider_id
    AND t.created_at IN (v.created_at, v.updated_at);

-- What a task was made for, so hiding that reaches each of them: the one it has now, those before, and every turn of one
-- that repeats.
ALTER TABLE tasks ADD COLUMN identity_document_id uuid, ADD COLUMN health_visit_id uuid,
  ADD FOREIGN KEY (household_id, identity_document_id) REFERENCES identity_documents (household_id, id)
    ON DELETE SET NULL (identity_document_id),
  ADD FOREIGN KEY (household_id, health_visit_id) REFERENCES health_visits (household_id, id)
    ON DELETE SET NULL (health_visit_id);
CREATE INDEX tasks_identity_document ON tasks (identity_document_id) WHERE identity_document_id IS NOT NULL;
CREATE INDEX tasks_health_visit ON tasks (health_visit_id) WHERE health_visit_id IS NOT NULL;
UPDATE tasks k SET identity_document_id = i.id FROM identity_documents i JOIN tasks r ON r.id = i.renewal_task_id
  WHERE k.id IN (r.id, r.series_id) OR k.series_id = coalesce(r.series_id, r.id);
-- An ID keeps only the task it has now. Those before were finished, and are known by the title they were given and by whom
-- they are about: of two such IDs, the one fewer people see. An open one with such a title is what someone wrote for
-- themselves.
CREATE FUNCTION pg_temp.renewal_of(type text) RETURNS text LANGUAGE sql IMMUTABLE
  RETURN CASE type WHEN 'passport' THEN 'passport' WHEN 'global_entry' THEN 'global entry' WHEN 'drivers_license' THEN 'driver''s license'
    WHEN 'social_security' THEN 'social security' WHEN 'state_id' THEN 'state id' ELSE 'other id' END;
UPDATE tasks k SET identity_document_id = (SELECT i.id FROM identity_documents i JOIN task_people l ON l.member_id = i.member_id
    WHERE l.task_id = k.id AND i.deleted_at IS NULL AND k.title LIKE 'Renew %’s ' || pg_temp.renewal_of(i.type)
    ORDER BY privacy_rank(i.visibility), i.id LIMIT 1)
  WHERE k.identity_document_id IS NULL AND k.completed_at IS NOT NULL AND k.title LIKE 'Renew %’s %';
UPDATE tasks k SET health_visit_id = v.id FROM health_visits v JOIN tasks r ON r.id = v.task_id
  WHERE k.id IN (r.id, r.series_id) OR k.series_id = coalesce(r.series_id, r.id);

-- Two entries for one doctor become one, with what was written on both. No visit decides who sees it where one of them
-- was added by hand, and no more people see it than saw either.
CREATE FUNCTION merge_care_entries(keep uuid, loser uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE health_care_team k SET
      role = CASE k.role WHEN 'other' THEN l.role ELSE k.role END,
      is_primary = k.is_primary OR l.is_primary,
      visibility = CASE WHEN privacy_rank(l.visibility) < privacy_rank(k.visibility) THEN l.visibility ELSE k.visibility END,
      from_visit_id = CASE WHEN l.from_visit_id IS NOT NULL THEN k.from_visit_id END,
      started_on = least(k.started_on, l.started_on),
      ended_on = CASE WHEN k.ended_on IS NULL OR l.ended_on IS NULL THEN NULL ELSE greatest(k.ended_on, l.ended_on) END,
      notes = left(concat_ws(E'\n\n', nullif(k.notes, ''), nullif(nullif(l.notes, ''), k.notes)), 10000)
    FROM health_care_team l WHERE k.id = keep AND l.id = loser;
  DELETE FROM health_care_team WHERE id = loser;
END $$;
-- Two providers that become one: entries for different eyes stay apart. Those its person and the adults see are not,
-- whether everyone else does too.
CREATE OR REPLACE FUNCTION merge_health_providers(keep uuid, loser uuid) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
  f record;
BEGIN
  FOR f IN SELECT k.id AS k, l.id AS l FROM health_care_team k
      JOIN health_care_team l ON l.member_id = k.member_id AND (l.visibility = k.visibility
        OR (privacy_rank(l.visibility) > 2 AND privacy_rank(k.visibility) > 2))
      WHERE k.provider_id = keep AND l.provider_id = loser ORDER BY l.visibility = k.visibility DESC LOOP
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

-- An ID for adults only is for adults, whatever a role may do in Family.
CREATE FUNCTION can_see_identity(person uuid, vis item_visibility) RETURNS boolean LANGUAGE sql STABLE
  RETURN CASE vis WHEN 'only_me' THEN person = current_member_id() AND access_to('family') <> 'none'
    WHEN 'adults' THEN is_adult() AND access_to('family') IN ('all', 'view')
    ELSE access_to('family') IN ('all', 'view') OR (access_to('family') = 'own' AND person = current_member_id()) END;
CREATE FUNCTION can_change_identity(person uuid, vis item_visibility) RETURNS boolean LANGUAGE sql STABLE
  RETURN can_change('family') AND can_see_identity(person, vis)
    AND (access_to('family') = 'all' OR person = current_member_id());
ALTER POLICY identity_read ON identity_documents
  USING (in_household(household_id) AND can_see_identity(member_id, visibility));
ALTER POLICY identity_write_delete ON identity_documents
  USING (in_household(household_id) AND can_change_identity(member_id, visibility));
ALTER POLICY identity_write_insert ON identity_documents
  WITH CHECK (in_household(household_id) AND can_change_identity(member_id, visibility));
ALTER POLICY identity_write_update ON identity_documents
  USING (in_household(household_id) AND can_change_identity(member_id, visibility))
  WITH CHECK (in_household(household_id) AND can_change_identity(member_id, visibility));

-- A private contact's folder keeps to its owner when the contact goes for good, however it goes.
CREATE FUNCTION keep_folder_private() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE folders SET private_to = OLD.owner_id WHERE contact_id = OLD.id AND private_to IS NULL;
  RETURN OLD;
END $$;
CREATE TRIGGER keep_folder_private BEFORE DELETE ON contacts FOR EACH ROW WHEN (OLD.visibility = 'only_me')
  EXECUTE FUNCTION keep_folder_private();
-- It was a private contact's, so an agent needs private contacts to see it.
CREATE OR REPLACE FUNCTION can_see_folder(parent uuid, project uuid, trip uuid, contact uuid, purchase uuid, person uuid,
  only_for uuid, health_person uuid, auto uuid) RETURNS boolean LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF access_to('documents') = 'none' THEN RETURN false; END IF;
  IF only_for IS NOT NULL AND NOT coalesce(only_for = current_member_id()
    AND (is_person() OR access_to('private_contacts') <> 'none'), false) THEN RETURN false; END IF;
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

-- The security log says no more about an ID that is only its person's, nor what someone chose for their tracker.
UPDATE audit_log l SET detail = '{}' WHERE event LIKE 'id.%' AND EXISTS (SELECT 1 FROM identity_documents i
  WHERE i.visibility = 'only_me' AND (i.id::text = l.detail ->> 'identityDocumentId'
    OR EXISTS (SELECT 1 FROM documents d WHERE d.identity_document_id = i.id AND d.id::text = l.detail ->> 'documentId')));
UPDATE audit_log SET detail = '{}' WHERE event LIKE '%.visibility' AND detail ? 'visibility';

-- What was hidden before now gets the same: what hangs on a record kept for adults is for them too, and lets go of what
-- its person wrote, where that is someone it is kept from.
CREATE FUNCTION pg_temp.sees_adults_only(person uuid, what text) RETURNS boolean LANGUAGE sql STABLE
  RETURN EXISTS (SELECT 1 FROM public.members m JOIN public.role_access a ON a.household_id = m.household_id
    AND a.role = m.role AND a.area = what WHERE m.id = person AND m.deleted_at IS NULL AND m.role IN ('owner', 'adult')
    AND a.level IN ('all', 'view'));
CREATE FUNCTION pg_temp.sees(who uuid, person uuid, vis public.item_visibility, what text) RETURNS boolean LANGUAGE sql STABLE
  RETURN CASE vis WHEN 'only_me' THEN who = person ELSE pg_temp.sees_adults_only(who, what) END;
CREATE FUNCTION pg_temp.kept_from(person uuid) RETURNS boolean LANGUAGE sql STABLE
  RETURN NOT pg_temp.sees_adults_only(person, 'health');
DO $$
DECLARE
  t text;
  c text;
BEGIN
  FOREACH t IN ARRAY ARRAY['health_tests', 'health_medication_courses', 'health_vision_prescriptions'] LOOP
    EXECUTE format('UPDATE %I x SET visit_id = NULL FROM health_visits v WHERE v.id = x.visit_id AND v.deleted_at IS NULL
      AND x.deleted_at IS NULL AND v.visibility = ''adults'' AND x.created_by = x.member_id AND pg_temp.kept_from(x.member_id)', t);
    EXECUTE format('UPDATE %I x SET visibility = ''adults'' FROM health_visits v WHERE v.id = x.visit_id
      AND x.deleted_at IS NULL AND v.deleted_at IS NULL AND v.visibility = ''adults'' AND privacy_rank(x.visibility) > 2', t);
  END LOOP;
  FOR t, c IN VALUES ('health_visits', 'visit_id'), ('health_tests', 'test_id'),
      ('health_medication_courses', 'medication_course_id'), ('health_vision_prescriptions', 'vision_prescription_id') LOOP
    EXECUTE format('DELETE FROM health_document_links l USING %I r, health_documents d WHERE r.id = l.%I
      AND d.id = l.health_document_id AND d.deleted_at IS NULL AND r.deleted_at IS NULL AND r.visibility = ''adults''
      AND d.created_by = d.member_id AND pg_temp.kept_from(d.member_id)', t, c);
    EXECUTE format('UPDATE health_documents d SET visibility = ''adults'' FROM %I r, health_document_links l
      WHERE r.id = l.%I AND d.id = l.health_document_id AND d.deleted_at IS NULL AND r.deleted_at IS NULL AND r.visibility = ''adults''
      AND privacy_rank(d.visibility) > 2', t, c);
    EXECUTE format('UPDATE health_notes n SET %2$I = NULL FROM %1$I r WHERE r.id = n.%2$I AND r.deleted_at IS NULL
      AND n.deleted_at IS NULL AND r.visibility = ''adults'' AND n.created_by = n.member_id AND pg_temp.kept_from(n.member_id)', t, c);
    EXECUTE format('UPDATE health_notes n SET visibility = ''adults'' FROM %1$I r WHERE r.id = n.%2$I
      AND n.deleted_at IS NULL AND r.deleted_at IS NULL AND r.visibility = ''adults'' AND privacy_rank(n.visibility) > 2', t, c);
  END LOOP;
END $$;
UPDATE health_notes n SET result_id = NULL FROM health_results r JOIN health_tests t ON t.id = r.test_id
  WHERE r.id = n.result_id AND t.deleted_at IS NULL AND t.visibility = 'adults' AND n.created_by = n.member_id
    AND n.deleted_at IS NULL
    AND pg_temp.kept_from(n.member_id);
UPDATE health_notes n SET visibility = 'adults' FROM health_results r JOIN health_tests t ON t.id = r.test_id
  WHERE r.id = n.result_id AND t.deleted_at IS NULL AND t.visibility = 'adults' AND privacy_rank(n.visibility) > 2
    AND n.deleted_at IS NULL;
-- A doctor is seen as the visit that brought them is, or as another visit to them that is as open as the entry. One the
-- person added stays theirs to see, and one kept for the adults stays the adults'.
UPDATE health_care_team t SET from_visit_id = NULL FROM health_visits v
  WHERE v.id = t.from_visit_id AND pg_temp.kept_from(t.member_id) AND ((v.visibility = 'adults' AND t.created_by = t.member_id)
    OR (v.visibility = 'only_me' AND t.visibility = 'adults'));
UPDATE health_care_team t SET from_visit_id = o.id FROM health_visits v, health_visits o
  WHERE v.id = t.from_visit_id AND privacy_rank(v.visibility) < privacy_rank(t.visibility) AND o.member_id = t.member_id
    AND o.provider_id = t.provider_id AND o.deleted_at IS NULL AND privacy_rank(o.visibility) >= privacy_rank(t.visibility);
UPDATE health_care_team t SET visibility = v.visibility FROM health_visits v
  WHERE v.id = t.from_visit_id AND privacy_rank(v.visibility) < privacy_rank(t.visibility);
-- The tasks of a hidden visit or ID are for those who see that. An open one that someone else has as well is left to
-- whoever of them sees it. One only others have passes to the person of an "Only me" record, or to the adult who added
-- what is for adults (the Owner, when that was nobody who sees it), without what was written on it. One that was private
-- already was never theirs to read: it goes, and they get another. One its own person
-- made stays theirs, and the record lets go of it. What was to be done for it stays in its project, for everyone there.
CREATE FUNCTION pg_temp.may_have_task(who uuid) RETURNS boolean LANGUAGE sql STABLE
  RETURN EXISTS (SELECT 1 FROM public.members m JOIN public.role_access a ON a.household_id = m.household_id
    AND a.role = m.role AND a.area = 'tasks' WHERE m.id = who AND m.deleted_at IS NULL AND a.level IN ('all', 'own'));
DO $$
DECLARE
  r record;
  heir uuid;
  theirs boolean;
  made uuid;
BEGIN
  FOR r IN SELECT k.id, k.household_id, k.completed_at, k.private, x.visibility, x.member_id, x.area, x.added_by, k.created_by,
      k.assignee_id
      FROM tasks k JOIN (
        SELECT id, visibility, member_id, created_by AS added_by, 'health' AS area FROM health_visits WHERE deleted_at IS NULL
        UNION ALL SELECT id, visibility, member_id, created_by, 'family' FROM identity_documents WHERE deleted_at IS NULL) x
      ON x.id IN (k.health_visit_id, k.identity_document_id)
      WHERE x.visibility IN ('only_me', 'adults') AND k.deleted_at IS NULL LOOP
    UPDATE work_items w SET milestone_id = l.milestone_id, task_id = NULL FROM task_projects l
      WHERE NOT r.private AND w.task_id = r.id AND l.task_id = w.task_id AND l.project_id = w.project_id;
    UPDATE tasks SET private = true WHERE id = r.id AND NOT private;
    CONTINUE WHEN r.completed_at IS NOT NULL;
    IF r.created_by = r.member_id AND NOT pg_temp.sees(r.member_id, r.member_id, r.visibility, r.area) THEN
      UPDATE health_visits SET task_id = NULL WHERE task_id = r.id;
      UPDATE identity_documents SET renewal_task_id = NULL WHERE renewal_task_id = r.id;
      CONTINUE;
    END IF;
    -- Who has it now, and sees what it is for: whoever is to do it, before whoever made it.
    heir := (SELECT m.id FROM members m WHERE m.id IN (r.created_by, r.assignee_id) AND m.deleted_at IS NULL
      AND pg_temp.sees(m.id, r.member_id, r.visibility, r.area)
      ORDER BY m.id IS NOT DISTINCT FROM r.assignee_id DESC LIMIT 1);
    theirs := heir IS NOT NULL;
    IF heir IS NULL THEN
      heir := (SELECT m.id FROM members m WHERE m.household_id = r.household_id AND m.deleted_at IS NULL
        AND (m.id IN (r.member_id, r.added_by) OR m.role = 'owner') AND m.role <> 'kid'
        AND pg_temp.sees(m.id, r.member_id, r.visibility, r.area) AND pg_temp.may_have_task(m.id)
        ORDER BY m.id IS NOT DISTINCT FROM r.added_by DESC, m.created_at LIMIT 1);
    END IF;
    IF heir IS NULL THEN
      UPDATE tasks SET deleted_at = now() WHERE id = r.id;
      UPDATE health_visits SET task_id = NULL WHERE task_id = r.id;
      UPDATE identity_documents SET renewal_task_id = NULL WHERE renewal_task_id = r.id;
    ELSIF r.private AND NOT theirs THEN
      INSERT INTO tasks (household_id, title, category_id, priority, due_on, rank, private, created_by, assignee_id,
          identity_document_id, health_visit_id)
        SELECT k.household_id, CASE r.area WHEN 'health' THEN 'Book a follow-up visit' || CASE WHEN heir = m.id THEN '' ELSE ' for ' || m.name END
            ELSE 'Renew ' || m.name || '’s ' || pg_temp.renewal_of(i.type) END,
          k.category_id, k.priority, k.due_on, k.rank, true, heir, heir, k.identity_document_id, k.health_visit_id
        FROM tasks k JOIN members m ON m.id = r.member_id LEFT JOIN identity_documents i ON i.id = k.identity_document_id
        WHERE k.id = r.id RETURNING id INTO made;
      IF r.area = 'family' THEN
        INSERT INTO task_people (household_id, task_id, member_id) VALUES (r.household_id, made, r.member_id);
      END IF;
      UPDATE health_visits SET task_id = made WHERE task_id = r.id;
      UPDATE identity_documents SET renewal_task_id = made WHERE renewal_task_id = r.id;
      DELETE FROM work_items WHERE task_id = r.id;
      UPDATE tasks SET deleted_at = now() WHERE id = r.id;
    ELSIF NOT theirs OR EXISTS (SELECT 1 FROM members m WHERE m.id IN (r.created_by, r.assignee_id) AND m.deleted_at IS NULL
        AND NOT pg_temp.sees(m.id, r.member_id, r.visibility, r.area)) THEN
      UPDATE tasks SET created_by = heir, assignee_id = heir, notes = CASE WHEN theirs THEN notes ELSE '' END WHERE id = r.id;
    END IF;
    DELETE FROM notifications n WHERE n.source_key LIKE 'ready:' || r.id || ':%' AND n.member_id IS DISTINCT FROM heir
      AND NOT pg_temp.sees(n.member_id, r.member_id, r.visibility, r.area);
  END LOOP;
END $$;
-- A follow-up that was called for its own person and is someone else's now says whose visit it is for.
UPDATE tasks k SET title = k.title || ' for ' || m.name FROM health_visits v JOIN members m ON m.id = v.member_id
  WHERE k.health_visit_id = v.id AND v.deleted_at IS NULL AND k.title = 'Book a follow-up visit'
    AND k.assignee_id <> v.member_id AND k.deleted_at IS NULL AND k.completed_at IS NULL;
-- And so do the notices that an ID expires.
DELETE FROM notifications n USING identity_documents i WHERE n.source_key LIKE 'id:' || i.id || ':%'
  AND i.visibility IN ('only_me', 'adults') AND NOT pg_temp.sees(n.member_id, i.member_id, i.visibility, 'family');
DROP FUNCTION pg_temp.may_have_task(uuid);
DROP FUNCTION pg_temp.kept_from(uuid);
DROP FUNCTION pg_temp.renewal_of(text);
DROP FUNCTION pg_temp.sees(uuid, uuid, public.item_visibility, text);
DROP FUNCTION pg_temp.sees_adults_only(uuid, text);
