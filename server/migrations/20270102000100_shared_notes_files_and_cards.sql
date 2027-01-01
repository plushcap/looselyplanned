-- One kind of note, one kind of file and one kind of card, whichever part of the app they are used in.

-- ── Notes ────────────────────────────────────────────────────────────────────────────
-- Health's notes and a contact's log were the same thing in two tables. A note is about one contact or about one
-- person's health, and keeps what each of them had. The journal's stay in the journal.
ALTER TABLE health_notes RENAME TO notes;
DO $$
DECLARE
  n text;
BEGIN
  FOR n IN SELECT conname FROM pg_constraint WHERE conrelid = 'notes'::regclass AND conname LIKE 'health\_notes%' AND contype <> 'n' LOOP
    EXECUTE format('ALTER TABLE notes RENAME CONSTRAINT %I TO %I', n, substr(n, 8));
  END LOOP;
  FOR n IN SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'notes' AND indexname LIKE 'health\_notes%' LOOP
    EXECUTE format('ALTER INDEX %I RENAME TO %I', n, substr(n, 8));
  END LOOP;
  FOR n IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'notes' AND policyname <> 'system_jobs' LOOP
    EXECUTE format('DROP POLICY %I ON notes', n);
  END LOOP;
END $$;
ALTER TABLE notes
  ALTER COLUMN member_id DROP NOT NULL,
  ADD COLUMN contact_id uuid,
  ADD FOREIGN KEY (household_id, contact_id) REFERENCES contacts (household_id, id) ON DELETE CASCADE,
  DROP CONSTRAINT notes_note_type_check;
INSERT INTO notes (id, household_id, contact_id, noted_on, note_type, body, follow_up_on, status, created_by, created_at, updated_at)
  SELECT id, household_id, contact_id, noted_on, replace(note_type, '-', '_'), body, follow_up_on,
    CASE status WHEN 'closed' THEN 'resolved' ELSE 'open' END, created_by, created_at, updated_at FROM contact_notes;
DROP TABLE contact_notes;
ALTER TABLE notes
  ADD CONSTRAINT notes_about CHECK (num_nonnulls(contact_id, member_id) = 1),
  -- What ties a note to a health record, and to an import, is a health note's.
  ADD CONSTRAINT notes_health_only CHECK (member_id IS NOT NULL OR num_nonnulls(biomarker_id, test_id, result_id, medication_id,
    medication_course_id, vision_prescription_id, provider_id, visit_id, import_key) = 0),
  ADD CONSTRAINT notes_note_type_check CHECK (CASE WHEN contact_id IS NOT NULL
    THEN note_type IN ('general', 'interaction', 'gift_idea', 'follow_up', 'other')
    ELSE note_type IN ('observation', 'symptom', 'side_effect', 'question_for_doctor', 'answer_from_doctor', 'decision', 'adherence',
      'lifestyle_change', 'source_excerpt', 'reminder', 'other') END);
CREATE INDEX notes_contact ON notes (contact_id, noted_on) WHERE contact_id IS NOT NULL AND deleted_at IS NULL;
CREATE POLICY area_read ON notes FOR SELECT USING (in_household(household_id)
  AND access_to(CASE WHEN contact_id IS NULL THEN 'health' ELSE 'shared_contacts' END) <> 'none');
CREATE POLICY area_write_insert ON notes FOR INSERT WITH CHECK (in_household(household_id)
  AND can_change(CASE WHEN contact_id IS NULL THEN 'health' ELSE 'shared_contacts' END));
CREATE POLICY area_write_update ON notes FOR UPDATE USING (in_household(household_id)
  AND can_change(CASE WHEN contact_id IS NULL THEN 'health' ELSE 'shared_contacts' END));
CREATE POLICY area_write_delete ON notes FOR DELETE USING (in_household(household_id)
  AND can_change(CASE WHEN contact_id IS NULL THEN 'health' ELSE 'shared_contacts' END));

-- ── Files ────────────────────────────────────────────────────────────────────────────
-- A health file is a file whose person's health it is about. What Health knows of it moves onto it, and the draws, visits,
-- courses and eye prescriptions it is about are links like any other.
DROP POLICY area_read ON documents;
DROP POLICY area_write_insert ON documents;
DROP POLICY area_write_update ON documents;
DROP POLICY area_write_delete ON documents;
DROP POLICY link_read ON document_links;
DROP POLICY link_write_insert ON document_links;
DROP POLICY link_write_update ON document_links;
DROP POLICY link_write_delete ON document_links;
ALTER TABLE documents
  ADD COLUMN health_member_id uuid,
  ADD COLUMN document_type text CHECK (document_type IN ('lab_report', 'eye_exam', 'medication_label', 'imaging', 'visit_summary', 'insurance', 'other')),
  ADD COLUMN dated_on date,
  ADD COLUMN title text CHECK (length(title) <= 200),
  ADD COLUMN panel_name text CHECK (length(panel_name) <= 100),
  ADD COLUMN source_document text CHECK (length(source_document) <= 300),
  ADD COLUMN is_primary boolean NOT NULL DEFAULT false,
  ADD COLUMN notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 10000),
  ADD COLUMN card_side text CHECK (card_side IN ('front', 'back')),
  ADD FOREIGN KEY (household_id, health_member_id) REFERENCES members (household_id, id);
ALTER TABLE documents DISABLE TRIGGER touch;
UPDATE documents d SET health_member_id = h.member_id, document_type = h.document_type, dated_on = h.dated_on, title = h.title,
    panel_name = h.panel_name, source_document = h.source_document, is_primary = h.is_primary, notes = h.notes,
    created_by = h.created_by, deleted_at = coalesce(d.deleted_at, h.deleted_at)
  FROM health_documents h WHERE h.id = d.health_document_id;
ALTER TABLE document_links
  ADD COLUMN test_id uuid,
  ADD COLUMN visit_id uuid,
  ADD COLUMN medication_course_id uuid,
  ADD COLUMN vision_prescription_id uuid,
  ADD FOREIGN KEY (household_id, test_id) REFERENCES health_tests (household_id, id) ON DELETE CASCADE,
  ADD FOREIGN KEY (household_id, visit_id) REFERENCES health_visits (household_id, id) ON DELETE CASCADE,
  ADD FOREIGN KEY (household_id, medication_course_id) REFERENCES health_medication_courses (household_id, id) ON DELETE CASCADE,
  ADD FOREIGN KEY (household_id, vision_prescription_id) REFERENCES health_vision_prescriptions (household_id, id) ON DELETE CASCADE,
  DROP CONSTRAINT document_links_check,
  ADD CONSTRAINT document_links_check CHECK (num_nonnulls(project_id, trip_id, purchase_id, member_id, auto_id, routine_id, auto_service_id,
    room_id, test_id, visit_id, medication_course_id, vision_prescription_id) = 1),
  DROP CONSTRAINT document_links_once,
  ADD CONSTRAINT document_links_once UNIQUE NULLS NOT DISTINCT (document_id, project_id, trip_id, purchase_id, member_id, auto_id, routine_id,
    auto_service_id, room_id, test_id, visit_id, medication_course_id, vision_prescription_id);
INSERT INTO document_links (id, household_id, document_id, test_id, visit_id, medication_course_id, vision_prescription_id, created_at, created_by)
  SELECT l.id, l.household_id, d.id, l.test_id, l.visit_id, l.medication_course_id, l.vision_prescription_id, l.created_at, d.created_by
    FROM health_document_links l JOIN documents d ON d.health_document_id = l.health_document_id;
CREATE INDEX document_links_test ON document_links (test_id) WHERE test_id IS NOT NULL;
CREATE INDEX document_links_visit ON document_links (visit_id) WHERE visit_id IS NOT NULL;
CREATE INDEX document_links_course ON document_links (medication_course_id) WHERE medication_course_id IS NOT NULL;
CREATE INDEX document_links_vision ON document_links (vision_prescription_id) WHERE vision_prescription_id IS NOT NULL;

-- ── Insurance cards ──────────────────────────────────────────────────────────────────
-- A card is one of a person's IDs: its number, its dates, what is printed of its holder, and a photo of each side. What it
-- says of the plan is the plan's, entered once for everyone on it.
CREATE TABLE insurance_plans (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households (id),
  kind text NOT NULL DEFAULT 'medical' CHECK (kind IN ('medical', 'dental', 'vision', 'prescription', 'other')),
  insurer text NOT NULL CHECK (length(insurer) BETWEEN 1 AND 200),
  group_name text CHECK (length(group_name) <= 200),
  plan_name text CHECK (length(plan_name) <= 200),
  network text CHECK (length(network) <= 200),
  group_number text CHECK (length(group_number) <= 60),
  plan_code text CHECK (length(plan_code) <= 60),
  rx_group text CHECK (length(rx_group) <= 60),
  rx_bin text CHECK (length(rx_bin) <= 60),
  rx_pcn text CHECK (length(rx_pcn) <= 60),
  -- What a visit costs, and the deductible and the most paid in a year, in the network and out of it, in cents.
  primary_care_cents bigint CHECK (primary_care_cents >= 0),
  preventive_cents bigint CHECK (preventive_cents >= 0),
  mental_health_cents bigint CHECK (mental_health_cents >= 0),
  specialist_cents bigint CHECK (specialist_cents >= 0),
  urgent_care_cents bigint CHECK (urgent_care_cents >= 0),
  emergency_cents bigint CHECK (emergency_cents >= 0),
  deductible_individual_in_cents bigint CHECK (deductible_individual_in_cents >= 0),
  deductible_individual_out_cents bigint CHECK (deductible_individual_out_cents >= 0),
  deductible_family_in_cents bigint CHECK (deductible_family_in_cents >= 0),
  deductible_family_out_cents bigint CHECK (deductible_family_out_cents >= 0),
  out_of_pocket_individual_in_cents bigint CHECK (out_of_pocket_individual_in_cents >= 0),
  out_of_pocket_individual_out_cents bigint CHECK (out_of_pocket_individual_out_cents >= 0),
  out_of_pocket_family_in_cents bigint CHECK (out_of_pocket_family_in_cents >= 0),
  out_of_pocket_family_out_cents bigint CHECK (out_of_pocket_family_out_cents >= 0),
  -- The phone numbers and websites on the back, one on each line: "Customer service: 800-555-0100".
  contact_lines text NOT NULL DEFAULT '' CHECK (length(contact_lines) <= 4000),
  claims_address text CHECK (length(claims_address) <= 500),
  notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 10000),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid DEFAULT current_member_id(),
  deleted_at timestamptz,
  UNIQUE (household_id, id)
);
ALTER TABLE insurance_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE insurance_plans FORCE ROW LEVEL SECURITY;
CREATE TRIGGER touch BEFORE UPDATE ON insurance_plans FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

ALTER TABLE identity_documents
  DROP CONSTRAINT identity_documents_type_check,
  ADD CONSTRAINT identity_documents_type_check
    CHECK (type IN ('passport', 'global_entry', 'drivers_license', 'social_security', 'state_id', 'health_insurance', 'other')),
  ADD COLUMN plan_id uuid,
  -- As printed on the card, beside its number.
  ADD COLUMN name_on_card text CHECK (length(name_on_card) <= 200),
  ADD COLUMN number_prefix text CHECK (length(number_prefix) <= 20),
  ADD COLUMN number_suffix text CHECK (length(number_suffix) <= 20),
  ADD FOREIGN KEY (household_id, plan_id) REFERENCES insurance_plans (household_id, id),
  ADD CONSTRAINT identity_documents_plan CHECK ((type = 'health_insurance') = (plan_id IS NOT NULL));
CREATE INDEX identity_documents_plan_id ON identity_documents (plan_id) WHERE plan_id IS NOT NULL;

-- Cards that say the same of their plan are on one. A deleted card never shares with one that is kept.
CREATE TEMP TABLE card_plans ON COMMIT DROP AS
  SELECT c.id AS card_id, p.plan_id, c.id = p.first_id AS leads FROM (
    SELECT h.id, first_value(h.id) OVER (PARTITION BY h.household_id, h.deleted_at IS NULL, to_jsonb(h) - ARRAY['id', 'member_id', 'member_name',
      'member_prefix', 'member_number_sealed', 'member_suffix', 'printed_on', 'front_document_id', 'back_document_id', 'created_at', 'updated_at',
      'created_by', 'deleted_at'] ORDER BY h.created_at, h.id) AS first_id FROM health_insurance h) c
  JOIN (SELECT id AS first_id, uuidv7() AS plan_id FROM health_insurance) p ON p.first_id = c.first_id;
INSERT INTO insurance_plans (id, household_id, kind, insurer, group_name, plan_name, network, group_number, plan_code, rx_group, rx_bin, rx_pcn,
    primary_care_cents, preventive_cents, mental_health_cents, specialist_cents, urgent_care_cents, emergency_cents, deductible_individual_in_cents,
    deductible_individual_out_cents, deductible_family_in_cents, deductible_family_out_cents, out_of_pocket_individual_in_cents,
    out_of_pocket_individual_out_cents, out_of_pocket_family_in_cents, out_of_pocket_family_out_cents, contact_lines, claims_address, notes,
    created_at, updated_at, created_by, deleted_at)
  SELECT p.plan_id, h.household_id, h.kind, h.insurer, h.group_name, h.plan_name, h.network, h.group_number, h.plan_code, h.rx_group, h.rx_bin, h.rx_pcn,
    h.primary_care_cents, h.preventive_cents, h.mental_health_cents, h.specialist_cents, h.urgent_care_cents, h.emergency_cents, h.deductible_individual_in_cents,
    h.deductible_individual_out_cents, h.deductible_family_in_cents, h.deductible_family_out_cents, h.out_of_pocket_individual_in_cents,
    h.out_of_pocket_individual_out_cents, h.out_of_pocket_family_in_cents, h.out_of_pocket_family_out_cents, h.contact_lines, h.claims_address, h.notes,
    h.created_at, h.updated_at, h.created_by, h.deleted_at
    FROM health_insurance h JOIN card_plans p ON p.card_id = h.id AND p.leads;
-- The number stays sealed to the card's id, in the same words as before.
INSERT INTO identity_documents (id, household_id, member_id, type, plan_id, name_on_card, number_prefix, number_sealed, number_suffix, issued_on,
    created_at, updated_at, created_by, deleted_at)
  SELECT h.id, h.household_id, h.member_id, 'health_insurance', p.plan_id, h.member_name, h.member_prefix, h.member_number_sealed, h.member_suffix,
    h.printed_on, h.created_at, h.updated_at, h.created_by, h.deleted_at FROM health_insurance h JOIN card_plans p ON p.card_id = h.id;
-- A photo of a side is the card's scan: on its card alone, in no folder.
ALTER TABLE documents DROP CONSTRAINT documents_check, DROP CONSTRAINT documents_health_check;
UPDATE documents d SET kind = 'id', identity_document_id = h.id, card_side = CASE WHEN d.health_document_id = h.front_document_id THEN 'front' ELSE 'back' END,
    health_member_id = NULL, document_type = NULL, folder_id = NULL
  FROM health_insurance h WHERE d.health_document_id IN (h.front_document_id, h.back_document_id);
DELETE FROM document_links l USING documents d WHERE d.id = l.document_id AND d.card_side IS NOT NULL;
ALTER TABLE documents ENABLE TRIGGER touch;
DROP TABLE health_insurance;
ALTER TABLE documents DROP COLUMN health_document_id;
DROP TABLE health_document_links;
DROP TABLE health_documents;
DROP FUNCTION health_link_target_seen(uuid, uuid, uuid, uuid);
DROP FUNCTION can_see_document(uuid, uuid, uuid);
DROP FUNCTION can_see_document_link(uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid);
ALTER TABLE documents
  ADD CONSTRAINT documents_id_check CHECK ((kind = 'id') = (identity_document_id IS NOT NULL)),
  ADD CONSTRAINT documents_health_check CHECK ((kind = 'health') = (health_member_id IS NOT NULL) AND (health_member_id IS NULL) = (document_type IS NULL)),
  ADD CONSTRAINT documents_card_side CHECK (card_side IS NULL OR identity_document_id IS NOT NULL);
CREATE UNIQUE INDEX documents_one_side ON documents (identity_document_id, card_side) WHERE card_side IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX documents_health_member ON documents (health_member_id, dated_on) WHERE health_member_id IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX documents_identity ON documents (identity_document_id) WHERE identity_document_id IS NOT NULL;

-- ── Who sees and changes them ────────────────────────────────────────────────────────
-- An insurance card is Family's and Healthcare's: whoever has either.
DO $$
DECLARE
  sees text := '(access_to(''family'') <> ''none'' OR access_to(''health'') <> ''none'')';
  changes text := '(can_change(''family'') OR can_change(''health''))';
  n text;
BEGIN
  FOR n IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'identity_documents' AND policyname <> 'system_jobs' LOOP
    EXECUTE format('DROP POLICY %I ON identity_documents', n);
  END LOOP;
  EXECUTE format('CREATE POLICY area_read ON insurance_plans FOR SELECT USING (in_household(household_id) AND %s)', sees);
  EXECUTE format('CREATE POLICY area_write_insert ON insurance_plans FOR INSERT WITH CHECK (in_household(household_id) AND %s)', changes);
  EXECUTE format('CREATE POLICY area_write_update ON insurance_plans FOR UPDATE USING (in_household(household_id) AND %s)', changes);
  EXECUTE format('CREATE POLICY area_write_delete ON insurance_plans FOR DELETE USING (in_household(household_id) AND %s)', changes);
  sees := format('CASE WHEN type = ''health_insurance'' THEN %s ELSE access_to(''family'') <> ''none'' END', sees);
  changes := format('CASE WHEN type = ''health_insurance'' THEN %s ELSE can_change(''family'') END', changes);
  EXECUTE format('CREATE POLICY area_read ON identity_documents FOR SELECT USING (in_household(household_id) AND %s)', sees);
  EXECUTE format('CREATE POLICY area_write_insert ON identity_documents FOR INSERT WITH CHECK (in_household(household_id) AND %s)', changes);
  EXECUTE format('CREATE POLICY area_write_update ON identity_documents FOR UPDATE USING (in_household(household_id) AND %s)', changes);
  EXECUTE format('CREATE POLICY area_write_delete ON identity_documents FOR DELETE USING (in_household(household_id) AND %s)', changes);
END $$;
CREATE POLICY system_jobs ON insurance_plans USING (is_system() AND household_id = current_household_id())
  WITH CHECK (is_system() AND household_id = current_household_id());

-- PL/pgSQL, as the policies of these tables read one another.
CREATE FUNCTION can_see_document(folder uuid, identity uuid, health_person uuid) RETURNS boolean LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF health_person IS NOT NULL THEN RETURN access_to('health') <> 'none'; END IF;
  IF identity IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM identity_documents i WHERE i.id = identity
    AND (i.type = 'health_insurance' OR access_to('documents') <> 'none')); END IF;
  IF access_to('documents') = 'none' THEN RETURN false; END IF;
  RETURN folder IS NULL OR EXISTS (SELECT 1 FROM folders f WHERE f.id = folder);
END $$;
CREATE FUNCTION can_change_document(folder uuid, identity uuid, health_person uuid) RETURNS boolean LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF NOT can_see_document(folder, identity, health_person) THEN RETURN false; END IF;
  IF health_person IS NOT NULL THEN RETURN can_change('health'); END IF;
  IF identity IS NOT NULL THEN RETURN can_change('family') OR (can_change('health')
    AND EXISTS (SELECT 1 FROM identity_documents i WHERE i.id = identity AND i.type = 'health_insurance')); END IF;
  RETURN can_change('documents');
END $$;
CREATE POLICY area_read ON documents FOR SELECT USING (in_household(household_id)
  AND can_see_document(folder_id, identity_document_id, health_member_id));
CREATE POLICY area_write_insert ON documents FOR INSERT WITH CHECK (in_household(household_id)
  AND can_change_document(folder_id, identity_document_id, health_member_id));
CREATE POLICY area_write_update ON documents FOR UPDATE USING (in_household(household_id)
  AND can_change_document(folder_id, identity_document_id, health_member_id));
CREATE POLICY area_write_delete ON documents FOR DELETE USING (in_household(household_id)
  AND can_change_document(folder_id, identity_document_id, health_member_id));

CREATE FUNCTION can_see_document_link(l document_links) RETURNS boolean LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM documents d WHERE d.id = l.document_id) THEN RETURN false; END IF;
  IF num_nonnulls(l.test_id, l.visit_id, l.medication_course_id, l.vision_prescription_id) = 1 THEN RETURN access_to('health') <> 'none'; END IF;
  IF access_to('documents') = 'none' THEN RETURN false; END IF;
  IF l.project_id IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM projects x WHERE x.id = l.project_id); END IF;
  IF l.trip_id IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM trips x WHERE x.id = l.trip_id); END IF;
  IF l.purchase_id IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM purchases x WHERE x.id = l.purchase_id); END IF;
  IF l.auto_id IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM autos x WHERE x.id = l.auto_id); END IF;
  IF l.routine_id IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM routines x WHERE x.id = l.routine_id); END IF;
  IF l.auto_service_id IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM auto_services x WHERE x.id = l.auto_service_id); END IF;
  IF l.room_id IS NOT NULL THEN RETURN EXISTS (SELECT 1 FROM rooms x WHERE x.id = l.room_id); END IF;
  -- On a person: an agent never reaches someone's own papers.
  RETURN is_person();
END $$;
CREATE FUNCTION can_change_document_link(l document_links) RETURNS boolean LANGUAGE plpgsql STABLE AS $$
BEGIN
  RETURN can_change(CASE WHEN num_nonnulls(l.test_id, l.visit_id, l.medication_course_id, l.vision_prescription_id) = 1 THEN 'health' ELSE 'documents' END)
    AND can_see_document_link(l);
END $$;
CREATE POLICY link_read ON document_links FOR SELECT USING (in_household(household_id) AND can_see_document_link(document_links));
CREATE POLICY link_write_insert ON document_links FOR INSERT WITH CHECK (in_household(household_id) AND can_change_document_link(document_links));
CREATE POLICY link_write_update ON document_links FOR UPDATE USING (in_household(household_id) AND can_change_document_link(document_links));
CREATE POLICY link_write_delete ON document_links FOR DELETE USING (in_household(household_id) AND can_change_document_link(document_links));
