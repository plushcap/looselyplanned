-- A file lives in one folder, and may show on more than one record. A receipt filed with a purchase also shows on the
-- project it was bought for; one lab report covers the visit, and each draw taken at it.

-- ── Projects, trips, purchases and people ─────────────────────────────────────────────
-- A contact's files are already its contact_documents: a file links to a contact there, and here to the rest.
CREATE TABLE document_links (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  document_id uuid NOT NULL,
  project_id uuid, trip_id uuid, purchase_id uuid, member_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid DEFAULT current_member_id(),
  UNIQUE (household_id, id),
  CHECK (num_nonnulls(project_id, trip_id, purchase_id, member_id) = 1),
  UNIQUE NULLS NOT DISTINCT (document_id, project_id, trip_id, purchase_id, member_id),
  FOREIGN KEY (household_id, document_id) REFERENCES documents (household_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, project_id) REFERENCES projects (household_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, trip_id) REFERENCES trips (household_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, purchase_id) REFERENCES purchases (household_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, member_id) REFERENCES members (household_id, id) ON DELETE CASCADE
);
CREATE INDEX document_links_project ON document_links (project_id) WHERE project_id IS NOT NULL;
CREATE INDEX document_links_trip ON document_links (trip_id) WHERE trip_id IS NOT NULL;
CREATE INDEX document_links_purchase ON document_links (purchase_id) WHERE purchase_id IS NOT NULL;
CREATE INDEX document_links_member ON document_links (member_id) WHERE member_id IS NOT NULL;

-- A link shows only when both ends do. A person's end shows as their folder in Family does: never to an agent.
CREATE FUNCTION can_see_document_link(doc uuid, project uuid, trip uuid, purchase uuid, person uuid) RETURNS boolean
  LANGUAGE sql STABLE
  RETURN access_to('documents') <> 'none' AND EXISTS (SELECT 1 FROM documents d WHERE d.id = doc) AND CASE
    WHEN project IS NOT NULL THEN EXISTS (SELECT 1 FROM projects x WHERE x.id = project)
    WHEN trip IS NOT NULL THEN EXISTS (SELECT 1 FROM trips x WHERE x.id = trip)
    WHEN purchase IS NOT NULL THEN EXISTS (SELECT 1 FROM purchases x WHERE x.id = purchase)
    ELSE is_person() AND (access_to('documents') IN ('all', 'view') OR person = current_member_id()) END;

ALTER TABLE document_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE document_links FORCE ROW LEVEL SECURITY;
CREATE POLICY system_jobs ON document_links USING (is_system() AND household_id = current_household_id())
  WITH CHECK (is_system() AND household_id = current_household_id());
CREATE POLICY link_read ON document_links FOR SELECT USING (in_household(household_id)
  AND can_see_document_link(document_id, project_id, trip_id, purchase_id, member_id));
CREATE POLICY link_write ON document_links USING (in_household(household_id) AND can_change('documents')
  AND can_see_document_link(document_id, project_id, trip_id, purchase_id, member_id));

-- ── Health: a file and the person's records it is about ──────────────────────────────
ALTER TABLE health_documents ADD UNIQUE (household_id, member_id, id);
CREATE TABLE health_document_links (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  member_id uuid NOT NULL,
  health_document_id uuid NOT NULL,
  test_id uuid, visit_id uuid, medication_course_id uuid, vision_prescription_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  CHECK (num_nonnulls(test_id, visit_id, medication_course_id, vision_prescription_id) = 1),
  UNIQUE NULLS NOT DISTINCT (health_document_id, test_id, visit_id, medication_course_id, vision_prescription_id),
  -- Each end is the same person's: a file is never about someone else's record.
  FOREIGN KEY (household_id, member_id, health_document_id) REFERENCES health_documents (household_id, member_id, id)
    ON DELETE CASCADE,
  FOREIGN KEY (household_id, member_id, test_id) REFERENCES health_tests (household_id, member_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, member_id, visit_id) REFERENCES health_visits (household_id, member_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, member_id, medication_course_id) REFERENCES health_medication_courses (household_id, member_id, id)
    ON DELETE CASCADE,
  FOREIGN KEY (household_id, member_id, vision_prescription_id)
    REFERENCES health_vision_prescriptions (household_id, member_id, id) ON DELETE CASCADE
);
CREATE INDEX health_document_links_test ON health_document_links (test_id) WHERE test_id IS NOT NULL;
CREATE INDEX health_document_links_visit ON health_document_links (visit_id) WHERE visit_id IS NOT NULL;
CREATE INDEX health_document_links_course ON health_document_links (medication_course_id) WHERE medication_course_id IS NOT NULL;
CREATE INDEX health_document_links_vision ON health_document_links (vision_prescription_id)
  WHERE vision_prescription_id IS NOT NULL;

-- A link shows when the file and the record both do, and changes with the file.
CREATE FUNCTION health_link_target_seen(test uuid, visit uuid, course uuid, vision uuid) RETURNS boolean
  LANGUAGE sql STABLE
  RETURN CASE
    WHEN test IS NOT NULL THEN EXISTS (SELECT 1 FROM health_tests x WHERE x.id = test)
    WHEN visit IS NOT NULL THEN EXISTS (SELECT 1 FROM health_visits x WHERE x.id = visit)
    WHEN course IS NOT NULL THEN EXISTS (SELECT 1 FROM health_medication_courses x WHERE x.id = course)
    ELSE EXISTS (SELECT 1 FROM health_vision_prescriptions x WHERE x.id = vision) END;
ALTER TABLE health_document_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE health_document_links FORCE ROW LEVEL SECURITY;
CREATE POLICY system_jobs ON health_document_links USING (is_system() AND household_id = current_household_id())
  WITH CHECK (is_system() AND household_id = current_household_id());
CREATE POLICY read ON health_document_links FOR SELECT USING (in_household(household_id)
  AND EXISTS (SELECT 1 FROM health_documents h WHERE h.id = health_document_id)
  AND health_link_target_seen(test_id, visit_id, medication_course_id, vision_prescription_id));
CREATE POLICY write ON health_document_links USING (in_household(household_id)
  AND EXISTS (SELECT 1 FROM health_documents h WHERE h.id = health_document_id AND can_change_health(h.member_id, h.visibility))
  AND health_link_target_seen(test_id, visit_id, medication_course_id, vision_prescription_id));

-- Each file's one record becomes its first link; the columns go.
INSERT INTO health_document_links (household_id, member_id, health_document_id, test_id, visit_id, medication_course_id,
  vision_prescription_id)
SELECT household_id, member_id, id, test_id, visit_id, medication_course_id, vision_prescription_id FROM health_documents
WHERE num_nonnulls(test_id, visit_id, medication_course_id, vision_prescription_id) = 1;
ALTER TABLE health_documents DROP CONSTRAINT health_documents_one_record,
  DROP COLUMN test_id, DROP COLUMN visit_id, DROP COLUMN medication_course_id, DROP COLUMN vision_prescription_id;
