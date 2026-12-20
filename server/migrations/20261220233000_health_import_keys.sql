-- A record brought in by a bulk import carries the sender's own stable name for it, such as garmin:2024-03-14:resting_hr,
-- so sending it again changes that record instead of adding a second one. A person's records are keyed per person, since
-- two people's trackers may use the same names; markers per household. A deleted record keeps its key, so an import
-- never brings it back.
ALTER TABLE health_biomarkers ADD COLUMN import_key text CHECK (length(import_key) BETWEEN 1 AND 200);
CREATE UNIQUE INDEX health_biomarkers_import_key ON health_biomarkers (household_id, import_key) WHERE import_key IS NOT NULL;

ALTER TABLE health_tests ADD COLUMN import_key text CHECK (length(import_key) BETWEEN 1 AND 200);
CREATE UNIQUE INDEX health_tests_import_key ON health_tests (household_id, member_id, import_key)
  WHERE import_key IS NOT NULL;

ALTER TABLE health_results ADD COLUMN import_key text CHECK (length(import_key) BETWEEN 1 AND 200);
CREATE UNIQUE INDEX health_results_import_key ON health_results (household_id, member_id, import_key)
  WHERE import_key IS NOT NULL;

ALTER TABLE health_notes ADD COLUMN import_key text CHECK (length(import_key) BETWEEN 1 AND 200);
CREATE UNIQUE INDEX health_notes_import_key ON health_notes (household_id, member_id, import_key)
  WHERE import_key IS NOT NULL;

-- A result is deleted outright, so the key of an imported one that a person deleted is kept here, and an import skips
-- it rather than bring it back. Only the system scope reads it: the import checks it, and the delete writes it.
CREATE TABLE health_deleted_import_keys (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  member_id uuid NOT NULL,
  import_key text NOT NULL CHECK (length(import_key) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  UNIQUE (household_id, member_id, import_key),
  FOREIGN KEY (household_id, member_id) REFERENCES members (household_id, id) ON DELETE CASCADE
);
ALTER TABLE health_deleted_import_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE health_deleted_import_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON health_deleted_import_keys USING (is_system() AND household_id = current_household_id())
  WITH CHECK (is_system() AND household_id = current_household_id());
