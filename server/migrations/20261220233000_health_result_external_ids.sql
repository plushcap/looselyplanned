-- A result brought in by a bulk import can carry the sender's own name for it, such as garmin:2024-03-14:resting_hr, so
-- sending it again changes that result instead of adding a second one. Unique per person: two people's trackers may use
-- the same names.
ALTER TABLE health_results ADD COLUMN external_id text CHECK (length(external_id) BETWEEN 1 AND 200);
CREATE UNIQUE INDEX health_results_external_id ON health_results (household_id, member_id, external_id)
  WHERE external_id IS NOT NULL;
