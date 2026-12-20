-- Health files move into Documents. A Health folder holds a folder for each person, made with them, and people add
-- their own folders below theirs. Every file in a person's Health folder is a health file: a health_documents row keeps
-- what Health knows of it (its type, date, record and who sees it) and the documents row keeps the file itself.
-- Who sees a health file is decided by Health's rules, through its record, wherever in that folder it is filed.

ALTER TABLE folders DROP CONSTRAINT folders_root_check,
  ADD CONSTRAINT folders_root_check CHECK (root IN ('projects', 'purchases', 'trips', 'contacts', 'family', 'health'));
-- A person's own folder in Health, beside the one in Family.
ALTER TABLE folders ADD COLUMN health_member_id uuid UNIQUE,
  ADD FOREIGN KEY (household_id, health_member_id) REFERENCES members (household_id, id);
ALTER TABLE folders DROP CONSTRAINT folders_check,
  ADD CONSTRAINT folders_check CHECK (num_nonnulls(root, project_id, trip_id, contact_id, purchase_id, member_id, health_member_id) <= 1);

ALTER TABLE documents ADD COLUMN health_document_id uuid UNIQUE,
  ADD FOREIGN KEY (household_id, health_document_id) REFERENCES health_documents (household_id, id) ON DELETE CASCADE;
ALTER TABLE documents DROP CONSTRAINT documents_kind_check,
  ADD CONSTRAINT documents_kind_check CHECK (kind IN ('receipt', 'warranty', 'manual', 'id', 'health', 'photo', 'other'));
ALTER TABLE documents ADD CONSTRAINT documents_health_check CHECK ((kind = 'health') = (health_document_id IS NOT NULL));

-- ── Who sees what ─────────────────────────────────────────────────────────────────────

DROP POLICY folders_read ON folders;
DROP POLICY folders_write ON folders;
DROP POLICY documents_read ON documents;
DROP POLICY documents_write ON documents;
DROP FUNCTION can_see_folder(uuid, uuid, uuid, uuid, uuid, uuid, uuid);
DROP FUNCTION can_see_document(uuid, uuid, uuid, item_visibility);

-- A person's Health folder shows to whoever sees their health records, as a record kept for the person and adults does.
CREATE FUNCTION can_see_folder(parent uuid, project uuid, trip uuid, contact uuid, purchase uuid, person uuid, only_for uuid,
  health_person uuid) RETURNS boolean LANGUAGE plpgsql STABLE AS $$
BEGIN
  RETURN access_to('documents') <> 'none' AND (only_for IS NULL OR only_for = current_member_id())
    AND (parent IS NULL OR EXISTS (SELECT 1 FROM folders x WHERE x.id = parent))
    AND (person IS NULL OR is_person())
    AND (health_person IS NULL OR can_see_health(health_person, 'person_and_adults'))
    AND (num_nonnulls(project, trip, contact, purchase, person) = 0
      OR EXISTS (SELECT 1 FROM projects x WHERE x.id = project) OR EXISTS (SELECT 1 FROM trips x WHERE x.id = trip)
      OR EXISTS (SELECT 1 FROM contacts x WHERE x.id = contact) OR EXISTS (SELECT 1 FROM purchases x WHERE x.id = purchase)
      OR (person IS NOT NULL AND (access_to('documents') IN ('all', 'view') OR person = current_member_id())));
END $$;
CREATE POLICY folders_read ON folders FOR SELECT USING (in_household(household_id)
  AND can_see_folder(parent_id, project_id, trip_id, contact_id, purchase_id, member_id, private_to, health_member_id));
CREATE POLICY folders_write ON folders USING (in_household(household_id) AND can_change('documents')
  AND (access_to('documents') = 'all' OR created_by = current_member_id())
  AND can_see_folder(parent_id, project_id, trip_id, contact_id, purchase_id, member_id, private_to, health_member_id));

-- A health file shows as its record does, to anyone with Health who may see it, without Documents too.
CREATE FUNCTION can_see_document(creator uuid, folder uuid, identity uuid, health uuid, vis item_visibility) RETURNS boolean
  LANGUAGE sql STABLE
  RETURN CASE
    WHEN health IS NOT NULL THEN EXISTS (SELECT 1 FROM health_documents h WHERE h.id = health)
    WHEN access_to('documents') = 'none' THEN false
    WHEN identity IS NOT NULL THEN EXISTS (SELECT 1 FROM identity_documents i WHERE i.id = identity)
    -- An agent sees a file only where it can see the folder: never in one it can't, whoever added the file.
    WHEN NOT is_person() AND folder IS NOT NULL AND NOT EXISTS (SELECT 1 FROM folders f WHERE f.id = folder) THEN false
    WHEN vis = 'only_me' THEN creator = current_member_id()
    WHEN vis = 'adults' AND NOT is_adult() THEN false
    WHEN access_to('documents') IN ('all', 'view') THEN folder IS NULL OR EXISTS (SELECT 1 FROM folders f WHERE f.id = folder)
    ELSE creator = current_member_id() OR EXISTS (SELECT 1 FROM folders f WHERE f.id = folder AND f.member_id = current_member_id()) END;
CREATE POLICY documents_read ON documents FOR SELECT USING (in_household(household_id)
  AND can_see_document(created_by, folder_id, identity_document_id, health_document_id, visibility));
-- A scan belongs to its ID, and a health file to its record: Family, and Health, decide who may change them.
CREATE POLICY documents_write ON documents USING (in_household(household_id) AND CASE
  WHEN health_document_id IS NOT NULL THEN EXISTS (SELECT 1 FROM health_documents h WHERE h.id = health_document_id
    AND can_change_health(h.member_id, h.visibility))
  WHEN identity_document_id IS NOT NULL THEN can_change('family')
  ELSE can_change('documents') END
  AND can_see_document(created_by, folder_id, identity_document_id, health_document_id, visibility));

-- ── The folders, and the files already kept ──────────────────────────────────────────

INSERT INTO folders (household_id, root, name, created_by) SELECT id, 'health', 'Health', NULL FROM households;
INSERT INTO folders (household_id, parent_id, name, health_member_id, created_by)
  SELECT m.household_id, r.id, m.name, m.id, NULL FROM members m JOIN folders r ON r.household_id = m.household_id AND r.root = 'health';

-- Each file keeps its id, its bytes on disk and its key. The key was sealed to its Health row; the server seals it
-- again to its documents row when it next starts, from this list, before it answers anyone.
CREATE TABLE files_to_reseal (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  document_id uuid NOT NULL UNIQUE,
  sealed_as text NOT NULL CHECK (sealed_as IN ('health_documents.key')),
  UNIQUE (household_id, id),
  FOREIGN KEY (household_id, document_id) REFERENCES documents (household_id, id) ON DELETE CASCADE
);
ALTER TABLE files_to_reseal ENABLE ROW LEVEL SECURITY;
ALTER TABLE files_to_reseal FORCE ROW LEVEL SECURITY;
CREATE POLICY system_jobs ON files_to_reseal USING (is_system() AND household_id = current_household_id())
  WITH CHECK (is_system() AND household_id = current_household_id());

INSERT INTO documents (id, household_id, folder_id, health_document_id, name, kind, mime, size_bytes, storage_key, key_sealed,
  visibility, created_at, updated_at, created_by, deleted_at)
SELECT h.id, h.household_id, f.id, h.id, h.name, 'health', h.mime, h.size_bytes, h.storage_key, h.key_sealed,
  h.visibility, h.created_at, h.updated_at, h.created_by, h.deleted_at
FROM health_documents h JOIN folders f ON f.health_member_id = h.member_id;
INSERT INTO files_to_reseal (household_id, document_id, sealed_as)
  SELECT household_id, id, 'health_documents.key' FROM documents WHERE kind = 'health';

ALTER TABLE health_documents DROP COLUMN name, DROP COLUMN mime, DROP COLUMN size_bytes, DROP COLUMN storage_key,
  DROP COLUMN key_sealed;
