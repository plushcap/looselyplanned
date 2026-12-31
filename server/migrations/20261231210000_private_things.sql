-- What is private shows no sign of itself, and what comes from it is as private as it is.

-- Who sees a health record comes in three kinds: its person alone, the adults, or its person with others. Two records of
-- different kinds may name the same doctor, day or key: refusing the second would tell its writer about the first. The
-- more private kind comes first.
CREATE FUNCTION privacy_kind(vis item_visibility) RETURNS integer LANGUAGE sql IMMUTABLE
  RETURN CASE vis WHEN 'only_me' THEN 1 WHEN 'adults' THEN 2 ELSE 3 END;

ALTER TABLE health_care_team DROP CONSTRAINT health_care_team_household_id_member_id_provider_id_key;
CREATE UNIQUE INDEX health_care_team_doctor
  ON health_care_team (household_id, member_id, provider_id, privacy_kind(visibility));
ALTER TABLE health_biomarker_targets DROP CONSTRAINT health_biomarker_targets_member_id_biomarker_id_daterange_excl;
ALTER TABLE health_biomarker_targets ADD CONSTRAINT health_biomarker_targets_one_at_a_time EXCLUDE USING gist
  (member_id WITH =, biomarker_id WITH =, privacy_kind(visibility) WITH =, daterange(starts_on, ends_on, '[]') WITH &&);
DROP INDEX health_tests_accession;
CREATE UNIQUE INDEX health_tests_accession ON health_tests (household_id, member_id, accession_number, privacy_kind(visibility))
  WHERE accession_number IS NOT NULL AND deleted_at IS NULL;
DROP INDEX health_tests_import_key;
CREATE UNIQUE INDEX health_tests_import_key ON health_tests (household_id, member_id, import_key, privacy_kind(visibility))
  WHERE import_key IS NOT NULL;
DROP INDEX health_notes_import_key;
CREATE UNIQUE INDEX health_notes_import_key ON health_notes (household_id, member_id, import_key, privacy_kind(visibility))
  WHERE import_key IS NOT NULL;
-- A record that changes kind may meet another with its key there. That never keeps it from being made private: a deleted
-- one gives its key up, and beside a living one it goes on without.
CREATE FUNCTION settle_import_key() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  taken boolean;
BEGIN
  EXECUTE format('UPDATE %I SET import_key = NULL WHERE household_id = $1 AND member_id = $2 AND import_key = $3
    AND id <> $4 AND deleted_at IS NOT NULL AND privacy_kind(visibility) = privacy_kind($5)', TG_TABLE_NAME)
    USING NEW.household_id, NEW.member_id, NEW.import_key, NEW.id, NEW.visibility;
  EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I WHERE household_id = $1 AND member_id = $2 AND import_key = $3
    AND id <> $4 AND privacy_kind(visibility) = privacy_kind($5))', TG_TABLE_NAME) INTO taken
    USING NEW.household_id, NEW.member_id, NEW.import_key, NEW.id, NEW.visibility;
  IF taken THEN NEW.import_key := NULL; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER settle_import_key BEFORE UPDATE OF visibility ON health_tests FOR EACH ROW
  WHEN (NEW.import_key IS NOT NULL AND privacy_kind(NEW.visibility) <> privacy_kind(OLD.visibility))
  EXECUTE FUNCTION settle_import_key();
CREATE TRIGGER settle_import_key BEFORE UPDATE OF visibility ON health_notes FOR EACH ROW
  WHEN (NEW.import_key IS NOT NULL AND privacy_kind(NEW.visibility) <> privacy_kind(OLD.visibility))
  EXECUTE FUNCTION settle_import_key();
-- An accession number the same: the draw that has it there keeps it.
CREATE FUNCTION settle_accession() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM health_tests t WHERE t.household_id = NEW.household_id AND t.member_id = NEW.member_id
      AND t.accession_number = NEW.accession_number AND t.id <> NEW.id AND t.deleted_at IS NULL
      AND privacy_kind(t.visibility) = privacy_kind(NEW.visibility)) THEN
    NEW.accession_number := NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER settle_accession BEFORE UPDATE OF visibility ON health_tests FOR EACH ROW
  WHEN (NEW.accession_number IS NOT NULL AND NEW.deleted_at IS NULL
    AND privacy_kind(NEW.visibility) <> privacy_kind(OLD.visibility))
  EXECUTE FUNCTION settle_accession();
-- A result shows as its draw does, so its key is its draw's.
DROP INDEX health_results_import_key;
CREATE UNIQUE INDEX health_results_import_key ON health_results (household_id, member_id, import_key, test_id)
  WHERE import_key IS NOT NULL;

-- The keys of imported records that are gone, with who could see each: only they are told it was deleted. Draws and
-- notes are kept here too once they are deleted for good.
ALTER TABLE health_deleted_import_keys
  ADD COLUMN kind text NOT NULL DEFAULT 'result' CHECK (kind IN ('test', 'result', 'note')),
  ADD COLUMN visibility item_visibility NOT NULL DEFAULT 'person_and_adults';
ALTER TABLE health_deleted_import_keys ALTER COLUMN kind DROP DEFAULT, ALTER COLUMN visibility DROP DEFAULT;
ALTER TABLE health_deleted_import_keys DROP CONSTRAINT health_deleted_import_keys_household_id_member_id_import_ke_key;
CREATE UNIQUE INDEX health_deleted_import_keys_key
  ON health_deleted_import_keys (household_id, member_id, kind, import_key, privacy_kind(visibility));
CREATE POLICY read ON health_deleted_import_keys FOR SELECT USING (in_household(household_id)
  AND can_see_health(member_id, visibility));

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
-- Where one has been run, everything here now counts: what was typed in by hand is in no export, so it does no harm.
INSERT INTO health_imported_records (household_id, record_id)
  SELECT r.household_id, r.id FROM (
    SELECT household_id, id FROM health_tests UNION ALL SELECT household_id, id FROM health_results
    UNION ALL SELECT household_id, id FROM health_biomarker_targets UNION ALL SELECT household_id, id FROM health_medication_courses
    UNION ALL SELECT household_id, id FROM health_vision_prescriptions UNION ALL SELECT household_id, id FROM health_notes
    UNION ALL SELECT household_id, id FROM health_documents) r
  WHERE EXISTS (SELECT 1 FROM contacts c WHERE c.household_id = r.household_id AND c.source = 'import'
    AND c.source_ref LIKE 'coralbase:%');

-- The visit that brought a doctor onto someone's care team, so hiding the visit hides the doctor.
ALTER TABLE health_care_team ADD COLUMN from_visit_id uuid,
  ADD FOREIGN KEY (household_id, member_id, from_visit_id) REFERENCES health_visits (household_id, member_id, id)
    ON DELETE SET NULL (from_visit_id);
CREATE INDEX health_care_team_from_visit ON health_care_team (from_visit_id) WHERE from_visit_id IS NOT NULL;
-- One made in the same moment as its visit came from it.
UPDATE health_care_team t SET from_visit_id = v.id FROM health_visits v
  WHERE v.household_id = t.household_id AND v.member_id = t.member_id AND v.provider_id = t.provider_id
    AND t.created_at IN (v.created_at, v.updated_at);

-- Two entries for one doctor become one, with what was written on both.
CREATE FUNCTION merge_care_entries(keep uuid, loser uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE health_care_team k SET
      role = CASE k.role WHEN 'other' THEN l.role ELSE k.role END,
      is_primary = k.is_primary OR l.is_primary,
      started_on = least(k.started_on, l.started_on),
      ended_on = CASE WHEN k.ended_on IS NULL OR l.ended_on IS NULL THEN NULL ELSE greatest(k.ended_on, l.ended_on) END,
      notes = left(concat_ws(E'\n\n', nullif(k.notes, ''), nullif(nullif(l.notes, ''), k.notes)), 10000)
    FROM health_care_team l WHERE k.id = keep AND l.id = loser;
  DELETE FROM health_care_team WHERE id = loser;
END $$;
-- Two providers that become one: what each kind of reader had stays theirs.
CREATE OR REPLACE FUNCTION merge_health_providers(keep uuid, loser uuid) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
  f record;
BEGIN
  FOR f IN SELECT k.id AS k, l.id AS l, l.visibility AS seen FROM health_care_team k
      JOIN health_care_team l ON l.member_id = k.member_id AND privacy_kind(l.visibility) = privacy_kind(k.visibility)
      WHERE k.provider_id = keep AND l.provider_id = loser LOOP
    UPDATE health_care_team SET visibility = f.seen WHERE id = f.k AND f.seen = 'person_and_adults';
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
    AND a.role = m.role AND a.area = what WHERE m.id = person AND m.role IN ('owner', 'adult')
    AND a.level IN ('all', 'view'));
CREATE FUNCTION pg_temp.kept_from(person uuid) RETURNS boolean LANGUAGE sql STABLE
  RETURN NOT pg_temp.sees_adults_only(person, 'health');
DO $$
DECLARE
  t text;
  c text;
BEGIN
  FOREACH t IN ARRAY ARRAY['health_tests', 'health_medication_courses', 'health_vision_prescriptions'] LOOP
    EXECUTE format('UPDATE %I x SET visit_id = NULL FROM health_visits v WHERE v.id = x.visit_id AND v.deleted_at IS NULL
      AND v.visibility = ''adults'' AND x.created_by = x.member_id AND pg_temp.kept_from(x.member_id)', t);
    EXECUTE format('UPDATE %I x SET visibility = ''adults'' FROM health_visits v WHERE v.id = x.visit_id
      AND v.deleted_at IS NULL AND v.visibility = ''adults'' AND privacy_kind(x.visibility) = 3', t);
  END LOOP;
  FOR t, c IN VALUES ('health_visits', 'visit_id'), ('health_tests', 'test_id'),
      ('health_medication_courses', 'medication_course_id'), ('health_vision_prescriptions', 'vision_prescription_id') LOOP
    EXECUTE format('DELETE FROM health_document_links l USING %I r, health_documents d WHERE r.id = l.%I
      AND d.id = l.health_document_id AND r.deleted_at IS NULL AND r.visibility = ''adults''
      AND d.created_by = d.member_id AND pg_temp.kept_from(d.member_id)', t, c);
    EXECUTE format('UPDATE health_documents d SET visibility = ''adults'' FROM %I r, health_document_links l
      WHERE r.id = l.%I AND d.id = l.health_document_id AND r.deleted_at IS NULL AND r.visibility = ''adults''
      AND privacy_kind(d.visibility) = 3', t, c);
    EXECUTE format('UPDATE health_notes n SET %2$I = NULL FROM %1$I r WHERE r.id = n.%2$I AND r.deleted_at IS NULL
      AND r.visibility = ''adults'' AND n.created_by = n.member_id AND pg_temp.kept_from(n.member_id)', t, c);
    EXECUTE format('UPDATE health_notes n SET visibility = ''adults'' FROM %1$I r WHERE r.id = n.%2$I
      AND r.deleted_at IS NULL AND r.visibility = ''adults'' AND privacy_kind(n.visibility) = 3', t, c);
  END LOOP;
END $$;
UPDATE health_notes n SET result_id = NULL FROM health_results r JOIN health_tests t ON t.id = r.test_id
  WHERE r.id = n.result_id AND t.deleted_at IS NULL AND t.visibility = 'adults' AND n.created_by = n.member_id
    AND pg_temp.kept_from(n.member_id);
UPDATE health_notes n SET visibility = 'adults' FROM health_results r JOIN health_tests t ON t.id = r.test_id
  WHERE r.id = n.result_id AND t.deleted_at IS NULL AND t.visibility = 'adults' AND privacy_kind(n.visibility) = 3;
-- A doctor is seen as the visit that brought them is, or as another visit to them that is as open as the entry.
UPDATE health_care_team t SET from_visit_id = o.id FROM health_visits v, health_visits o
  WHERE v.id = t.from_visit_id AND privacy_kind(v.visibility) < privacy_kind(t.visibility) AND o.member_id = t.member_id
    AND o.provider_id = t.provider_id AND o.deleted_at IS NULL AND privacy_kind(o.visibility) >= privacy_kind(t.visibility);
UPDATE health_care_team t SET visibility = v.visibility FROM health_visits v
  WHERE v.id = t.from_visit_id AND privacy_kind(v.visibility) < privacy_kind(t.visibility);
-- The open task of a hidden visit or ID is for those who see that. One that someone else has passes to who does see it,
-- without what was written on it, and goes where that is nobody, or a Kid.
DO $$
DECLARE
  r record;
  heir uuid;
BEGIN
  FOR r IN SELECT k.id, x.visibility, x.member_id, x.area, k.created_by, k.assignee_id FROM tasks k JOIN (
        SELECT task_id, visibility, member_id, 'health' AS area FROM health_visits WHERE deleted_at IS NULL
        UNION ALL SELECT renewal_task_id, visibility, member_id, 'family' FROM identity_documents WHERE deleted_at IS NULL) x
      ON x.task_id = k.id WHERE x.visibility IN ('only_me', 'adults') AND k.completed_at IS NULL AND k.deleted_at IS NULL LOOP
    heir := (SELECT m.id FROM members m WHERE m.id IN (r.member_id, r.created_by, r.assignee_id) AND m.deleted_at IS NULL
      AND CASE r.visibility WHEN 'only_me' THEN m.id = r.member_id AND m.role <> 'kid'
        ELSE m.id IN (r.created_by, r.assignee_id) AND pg_temp.sees_adults_only(m.id, r.area) END LIMIT 1);
    IF (r.visibility = 'only_me' AND coalesce(r.created_by, r.member_id) = r.member_id
          AND coalesce(r.assignee_id, r.member_id) = r.member_id)
        OR (r.visibility = 'adults' AND (r.created_by IS NULL OR pg_temp.sees_adults_only(r.created_by, r.area))
          AND (r.assignee_id IS NULL OR pg_temp.sees_adults_only(r.assignee_id, r.area))) THEN
      UPDATE tasks SET private = true WHERE id = r.id AND NOT private;
    ELSIF heir IS NULL THEN
      UPDATE tasks SET private = true, deleted_at = now() WHERE id = r.id;
    ELSE
      UPDATE tasks SET private = true, created_by = heir, assignee_id = heir, notes = '' WHERE id = r.id;
    END IF;
  END LOOP;
END $$;
-- And so do the notices that an ID expires.
DELETE FROM notifications n USING identity_documents i WHERE n.source_key LIKE 'id:' || i.id || ':%'
  AND CASE i.visibility WHEN 'only_me' THEN n.member_id <> i.member_id
    WHEN 'adults' THEN NOT pg_temp.sees_adults_only(n.member_id, 'family') ELSE false END;
DROP FUNCTION pg_temp.kept_from(uuid);
DROP FUNCTION pg_temp.sees_adults_only(uuid, text);
