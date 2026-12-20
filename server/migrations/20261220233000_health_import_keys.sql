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
