-- What is private shows no sign of itself, and what comes from it is as private as it is.

-- Who sees a health record comes in three kinds: its person alone, the adults, or its person with others. Two records of
-- different kinds may name the same doctor, day or key: refusing the second would tell its writer about the first.
CREATE FUNCTION privacy_kind(vis item_visibility) RETURNS text LANGUAGE sql IMMUTABLE
  RETURN CASE vis WHEN 'only_me' THEN 'only_me' WHEN 'adults' THEN 'adults' ELSE 'shared' END;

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

-- Two providers that become one: what each kind of reader had stays theirs.
CREATE OR REPLACE FUNCTION merge_health_providers(keep uuid, loser uuid) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
  f record;
BEGIN
  UPDATE health_care_team k SET
      role = CASE k.role WHEN 'other' THEN l.role ELSE k.role END,
      is_primary = k.is_primary OR l.is_primary,
      started_on = least(k.started_on, l.started_on),
      ended_on = CASE WHEN k.ended_on IS NULL OR l.ended_on IS NULL THEN NULL ELSE greatest(k.ended_on, l.ended_on) END,
      notes = left(concat_ws(E'\n\n', nullif(k.notes, ''), nullif(nullif(l.notes, ''), k.notes)), 10000),
      visibility = CASE WHEN 'person_and_adults' IN (k.visibility, l.visibility) THEN 'person_and_adults' ELSE k.visibility END
    FROM health_care_team l WHERE k.provider_id = keep AND l.provider_id = loser AND l.member_id = k.member_id
      AND privacy_kind(l.visibility) = privacy_kind(k.visibility);
  DELETE FROM health_care_team l USING health_care_team k
    WHERE l.provider_id = loser AND k.provider_id = keep AND k.member_id = l.member_id
      AND privacy_kind(l.visibility) = privacy_kind(k.visibility);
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
ALTER POLICY identity_read ON identity_documents USING (in_household(household_id) AND CASE visibility
  WHEN 'only_me' THEN member_id = current_member_id() AND access_to('family') <> 'none'
  WHEN 'adults' THEN is_adult() AND access_to('family') IN ('all', 'view')
  ELSE access_to('family') IN ('all', 'view') OR (access_to('family') = 'own' AND member_id = current_member_id()) END);
ALTER POLICY identity_write_delete ON identity_documents USING (in_household(household_id) AND can_change('family')
  AND CASE visibility WHEN 'only_me' THEN member_id = current_member_id()
    WHEN 'adults' THEN is_adult() AND access_to('family') = 'all'
    ELSE access_to('family') = 'all' OR member_id = current_member_id() END);
ALTER POLICY identity_write_insert ON identity_documents WITH CHECK (in_household(household_id) AND can_change('family')
  AND CASE visibility WHEN 'only_me' THEN member_id = current_member_id()
    WHEN 'adults' THEN is_adult() AND access_to('family') = 'all'
    ELSE access_to('family') = 'all' OR member_id = current_member_id() END);
ALTER POLICY identity_write_update ON identity_documents USING (in_household(household_id) AND can_change('family')
  AND CASE visibility WHEN 'only_me' THEN member_id = current_member_id()
    WHEN 'adults' THEN is_adult() AND access_to('family') = 'all'
    ELSE access_to('family') = 'all' OR member_id = current_member_id() END)
  WITH CHECK (in_household(household_id) AND can_change('family')
  AND CASE visibility WHEN 'only_me' THEN member_id = current_member_id()
    WHEN 'adults' THEN is_adult() AND access_to('family') = 'all'
    ELSE access_to('family') = 'all' OR member_id = current_member_id() END);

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
