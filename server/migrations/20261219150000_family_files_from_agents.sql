-- A person's own folder in Family holds papers like birth certificates and immunization records.
-- Agents never see it, its subfolders or their files, as they never see ID scans.
CREATE OR REPLACE FUNCTION is_person() RETURNS boolean LANGUAGE sql STABLE
  RETURN coalesce(current_setting('app.agent_scopes', true), '') = '';

CREATE OR REPLACE FUNCTION can_see_folder(parent uuid, project uuid, trip uuid, contact uuid, purchase uuid, person uuid, only_for uuid) RETURNS boolean LANGUAGE plpgsql STABLE AS $$
BEGIN
  RETURN access_to('documents') <> 'none' AND (only_for IS NULL OR only_for = current_member_id())
    AND (parent IS NULL OR EXISTS (SELECT 1 FROM folders x WHERE x.id = parent))
    AND (person IS NULL OR is_person())
    AND (num_nonnulls(project, trip, contact, purchase, person) = 0
      OR EXISTS (SELECT 1 FROM projects x WHERE x.id = project) OR EXISTS (SELECT 1 FROM trips x WHERE x.id = trip)
      OR EXISTS (SELECT 1 FROM contacts x WHERE x.id = contact) OR EXISTS (SELECT 1 FROM purchases x WHERE x.id = purchase)
      OR (person IS NOT NULL AND (access_to('documents') IN ('all', 'view') OR person = current_member_id())));
END $$;

CREATE OR REPLACE FUNCTION can_see_document(creator uuid, folder uuid, identity uuid, vis item_visibility) RETURNS boolean LANGUAGE sql STABLE
  RETURN CASE
    WHEN identity IS NOT NULL THEN EXISTS (SELECT 1 FROM identity_documents i WHERE i.id = identity)
    -- An agent sees a file only where it can see the folder: never in one it can't, whoever added the file.
    WHEN NOT is_person() AND folder IS NOT NULL AND NOT EXISTS (SELECT 1 FROM folders f WHERE f.id = folder) THEN false
    WHEN vis = 'only_me' THEN creator = current_member_id()
    WHEN vis = 'adults' AND NOT is_adult() THEN false
    WHEN access_to('documents') IN ('all', 'view') THEN folder IS NULL OR EXISTS (SELECT 1 FROM folders f WHERE f.id = folder)
    ELSE creator = current_member_id() OR EXISTS (SELECT 1 FROM folders f WHERE f.id = folder AND f.member_id = current_member_id()) END;
