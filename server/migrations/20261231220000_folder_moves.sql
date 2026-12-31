-- People arrange folders themselves: inside an item's folder too, and in an order they choose.

ALTER TABLE folders ADD COLUMN position integer;
COMMENT ON COLUMN folders.position IS 'Its place among its neighbors once someone has ordered them. Those without one come after, by name.';
CREATE INDEX folders_parent ON folders (parent_id) WHERE deleted_at IS NULL;
-- Files are listed newest first, a page at a time.
CREATE INDEX documents_newest ON documents (created_at DESC, id) WHERE deleted_at IS NULL;

-- Whoever sees only their own files sees those in their Family folder, and now those in the folders inside it.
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
  RETURN EXISTS (
    WITH RECURSIVE up AS (
      SELECT f.parent_id, f.member_id FROM folders f WHERE f.id = folder
      UNION SELECT p.parent_id, p.member_id FROM folders p JOIN up ON p.id = up.parent_id)
    SELECT 1 FROM up WHERE up.member_id = current_member_id());
END $$;
