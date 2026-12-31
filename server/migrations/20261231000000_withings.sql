-- Withings joins Whoop and Hevy: a person connects their own account, and the server reads what their scale measured.

ALTER TABLE health_device_connections
  DROP CONSTRAINT health_device_connections_provider_check,
  ADD CONSTRAINT health_device_connections_provider_check CHECK (provider IN ('whoop', 'hevy', 'withings'));

ALTER TABLE health_readings
  DROP CONSTRAINT health_readings_source_check,
  ADD CONSTRAINT health_readings_source_check CHECK (source IN ('whoop', 'withings', 'manual')),
  -- What measured it, as the provider names it: two scales don't agree, so a chart shows where one took over.
  ADD COLUMN device text CHECK (length(device) BETWEEN 1 AND 100),
  -- The time zone it was measured in, where the provider says, to tell the time the person's clock showed.
  ADD COLUMN time_zone text CHECK (length(time_zone) BETWEEN 1 AND 100),
  -- The account at the provider it came from, as health_device_connections.external_user_id: a read deletes what its own
  -- account no longer has, and never what another account of the same person brought in. Kept when that is disconnected,
  -- as the person can come back to it. Null for what was read before this.
  ADD COLUMN account text CHECK (length(account) <= 100);

-- What Withings measured is for people: no agent sees or changes it, whoever it works for and whatever it was given.
-- Restrictive, so it narrows every other policy here, and one added later too.
CREATE POLICY withings_people_only ON health_readings AS RESTRICTIVE USING (source <> 'withings' OR is_person());

-- Weight and BMI are on the Body tab now, also where they were added by hand among the rest of Fitness.
UPDATE health_biomarkers SET domain = 'body_composition'
WHERE key IN ('weight', 'body-weight', 'bmi', 'body-mass-index') AND domain IN ('fitness', 'vital_sign');

-- A blank unit is none.
UPDATE health_biomarkers SET canonical_unit = NULL WHERE canonical_unit = '';
-- A result with no unit is in its marker's. Written down, as new ones are: the household may change the marker's.
UPDATE health_results r
SET value_canonical = coalesce(r.value_canonical, r.value_numeric), canonical_unit = b.canonical_unit
FROM health_biomarkers b
WHERE b.id = r.biomarker_id AND b.canonical_unit IS NOT NULL AND coalesce(r.canonical_unit, '') = ''
  AND (r.value_canonical IS NOT NULL OR (r.value_numeric IS NOT NULL AND coalesce(r.unit, '') = ''));
-- One converted to the marker's unit as that was written then is in it still, but for units there is a way between, which
-- say what the household changed it from.
UPDATE health_results r SET canonical_unit = b.canonical_unit
FROM health_biomarkers b
WHERE b.id = r.biomarker_id AND b.canonical_unit IS NOT NULL AND r.canonical_unit <> b.canonical_unit
  AND r.value_canonical IS NOT NULL
  AND lower(r.canonical_unit) !~ '^(°?[cf]|lbs?|pounds?|kgs?|kilograms?|h|hrs?|hours?|min|mins|minutes?|s|secs?|seconds?|kcal|kj)$';
-- A reading saved while its marker's unit was blank is in the tracker's own.
UPDATE health_readings r SET unit = CASE
    WHEN b.key = 'weight' OR lower(b.name) = 'body weight' THEN 'lb'
    WHEN b.key = 'skin-temperature' THEN 'C'
    WHEN b.key = 'total-calories' THEN 'kcal'
    WHEN b.key IN ('sleep-duration', 'light-sleep-duration', 'deep-sleep-duration', 'rem-sleep-duration', 'awake-time')
      THEN 'min' END
FROM health_biomarkers b WHERE b.id = r.biomarker_id AND r.source = 'whoop' AND r.unit = '';
