-- Health: lab draws and their results, a catalogue of what can be measured, medications and supplements with every
-- course of taking them, eye prescriptions, conditions, notes and the documents behind them. The shape follows a proven
-- personal health model, fitted to this schema: household_id is the tenant, people are members, and doctors, clinics
-- and labs are contacts with a health_providers row for what Health needs to know about them.
--
-- Who sees what: a new area, Health. The catalogues (providers, biomarkers, LOINC codes, medications) are the household's
-- and show to anyone with Health. A person's own records carry a visibility, Person and adults unless changed, and
-- show by it: to the person, to adults with Health, and never past "Only me". An agent sees only its own person's.

-- Two targets of one person for one marker never cover the same day: an exclusion constraint holds it whoever writes,
-- whatever they can see, and two writes at once can't both slip past it.
CREATE EXTENSION IF NOT EXISTS btree_gist;

INSERT INTO role_access (household_id, role, area, level)
SELECT h.id, r.role::member_role, 'health', r.level::access_level FROM households h CROSS JOIN (VALUES
  ('owner', 'all'), ('adult', 'all'), ('teen', 'own'), ('kid', 'none')) r(role, level)
ON CONFLICT DO NOTHING;

-- Sex-specific reference ranges (HDL, ferritin, hemoglobin) read this. It shows where the rest of the profile does.
ALTER TABLE member_profiles ADD COLUMN biological_sex text CHECK (biological_sex IN ('male', 'female', 'intersex', 'unspecified'));

-- Whether the caller sees one person's record of this visibility. 'own' sees only the person's own; an agent only its person's.
CREATE FUNCTION can_see_health(person uuid, vis item_visibility) RETURNS boolean LANGUAGE sql STABLE
  RETURN access_to('health') <> 'none' AND (is_person() OR person = current_member_id()) AND CASE vis
    WHEN 'only_me' THEN person = current_member_id()
    WHEN 'adults' THEN is_adult() AND access_to('health') IN ('all', 'view')
    WHEN 'person_and_adults' THEN person = current_member_id() OR (is_adult() AND access_to('health') IN ('all', 'view'))
    ELSE person = current_member_id() OR access_to('health') IN ('all', 'view') END;
-- Changing one: everything the caller sees with 'all', only their own with 'own'.
CREATE FUNCTION can_change_health(person uuid, vis item_visibility) RETURNS boolean LANGUAGE sql STABLE
  RETURN can_change('health') AND can_see_health(person, vis) AND (access_to('health') = 'all' OR person = current_member_id());
-- The catalogues: anyone with Health reads them; whoever may change everything in Health keeps them.
CREATE FUNCTION keeps_health_lists() RETURNS boolean LANGUAGE sql STABLE
  RETURN access_to('health') = 'all' AND can_change('health');

-- ── Catalogues ────────────────────────────────────────────────────────────────────────

-- Whoever orders, performs or produces a measurement. A lab, clinic, physician or program is a contact as well, where
-- its address and phone live; a device or the person themselves has none.
CREATE TABLE health_providers (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  key text NOT NULL CHECK (key ~ '^[a-z0-9]+([_-][a-z0-9]+)*$' AND length(key) <= 80),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  kind text NOT NULL CHECK (kind IN ('performing_lab', 'physician', 'clinic', 'program', 'device', 'self')),
  contact_id uuid,
  -- The federal lab ID: the surest way to tell that two spellings of a lab are one lab.
  clia_number text CHECK (length(clia_number) <= 20),
  aliases text[] NOT NULL DEFAULT '{}' CHECK (cardinality(aliases) <= 50),
  notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 10000),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid DEFAULT current_member_id(), deleted_at timestamptz,
  UNIQUE (household_id, id),
  CHECK ((kind IN ('device', 'self')) <= (contact_id IS NULL)),
  FOREIGN KEY (household_id, contact_id) REFERENCES contacts (household_id, id) ON DELETE SET NULL (contact_id)
);
CREATE UNIQUE INDEX health_providers_key ON health_providers (household_id, key) WHERE deleted_at IS NULL;

-- A local copy of the LOINC codes the biomarkers use, from the official release, so a code can be read and checked.
CREATE TABLE health_loinc (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  code text NOT NULL CHECK (code ~ '^[0-9]{1,7}-[0-9]$'),
  component text NOT NULL CHECK (length(component) BETWEEN 1 AND 300),
  property text CHECK (length(property) <= 40), time_aspect text CHECK (length(time_aspect) <= 40),
  loinc_system text CHECK (length(loinc_system) <= 100), scale_type text CHECK (length(scale_type) <= 20),
  method_type text CHECK (length(method_type) <= 200), loinc_class text CHECK (length(loinc_class) <= 100),
  long_common_name text NOT NULL CHECK (length(long_common_name) BETWEEN 1 AND 500),
  shortname text CHECK (length(shortname) <= 200),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'TRIAL', 'DISCOURAGED', 'DEPRECATED')),
  version_first_released text CHECK (length(version_first_released) <= 20),
  version_last_changed text CHECK (length(version_last_changed) <= 20),
  release_version text NOT NULL CHECK (length(release_version) BETWEEN 1 AND 20),
  notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 10000),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  UNIQUE (household_id, code)
);

-- Everything that can be measured: blood markers, vitals, body composition, fitness. Values in a range are in its
-- canonical unit. A result is judged against the person's target, then this optimal range, then the lab's own range.
CREATE TABLE health_biomarkers (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  key text NOT NULL CHECK (key ~ '^[a-z0-9]+([_-][a-z0-9]+)*$' AND length(key) <= 80),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  short_code text CHECK (length(short_code) <= 40),
  aliases text[] NOT NULL DEFAULT '{}' CHECK (cardinality(aliases) <= 100),
  loinc_code text CHECK (loinc_code ~ '^[0-9]{1,7}-[0-9]$'),
  domain text NOT NULL CHECK (domain IN ('blood', 'urine', 'saliva', 'stool', 'vital_sign', 'body_composition', 'fitness',
    'imaging', 'genetic', 'other')),
  category text NOT NULL CHECK (category IN ('lipids', 'hematology', 'metabolic', 'thyroid', 'hormones', 'vitamins_minerals',
    'liver', 'kidney', 'electrolytes', 'inflammation', 'cardiovascular', 'cancer_screening', 'immune', 'toxins',
    'body_composition', 'cardiorespiratory', 'activity', 'sleep', 'recovery', 'vitals', 'other')),
  default_panel text CHECK (length(default_panel) <= 200),
  value_type text NOT NULL DEFAULT 'numeric' CHECK (value_type IN ('numeric', 'qualitative', 'ratio', 'calculated')),
  canonical_unit text CHECK (length(canonical_unit) <= 40),
  -- Multipliers to the canonical unit, by unit as printed: {"mmol/L": 38.67}.
  unit_conversions jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(unit_conversions) = 'object'),
  decimal_places smallint CHECK (decimal_places BETWEEN 0 AND 6),
  cadence text NOT NULL DEFAULT 'episodic' CHECK (cadence IN ('episodic', 'daily', 'continuous')),
  default_aggregation text CHECK (default_aggregation IN ('point', 'daily_avg', 'daily_min', 'daily_max', 'daily_sum')),
  baseline_type text CHECK (baseline_type IN ('population_range', 'personal_baseline')),
  direction text NOT NULL DEFAULT 'in_range' CHECK (direction IN ('in_range', 'lower_is_better', 'higher_is_better')),
  conventional_low numeric, conventional_high numeric,
  default_optimal_low numeric, default_optimal_high numeric,
  optimal_source text CHECK (length(optimal_source) <= 500),
  range_notes text NOT NULL DEFAULT '' CHECK (length(range_notes) <= 20000),
  description text NOT NULL DEFAULT '' CHECK (length(description) <= 20000),
  why_it_matters text NOT NULL DEFAULT '' CHECK (length(why_it_matters) <= 20000),
  influenced_by text[] NOT NULL DEFAULT '{}' CHECK (cardinality(influenced_by) <= 50),
  sort_order integer,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid DEFAULT current_member_id(), deleted_at timestamptz,
  UNIQUE (household_id, id),
  CHECK (conventional_low IS NULL OR conventional_high IS NULL OR conventional_low <= conventional_high),
  CHECK (default_optimal_low IS NULL OR default_optimal_high IS NULL OR default_optimal_low <= default_optimal_high)
);
CREATE UNIQUE INDEX health_biomarkers_key ON health_biomarkers (household_id, key) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX health_biomarkers_name ON health_biomarkers (household_id, lower(name)) WHERE deleted_at IS NULL;

-- Everything a person takes: prescriptions, over-the-counter products and supplements, in one catalogue.
CREATE TABLE health_medications (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  key text NOT NULL CHECK (key ~ '^[a-z0-9]+([_-][a-z0-9]+)*$' AND length(key) <= 80),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  kind text NOT NULL CHECK (kind IN ('prescription', 'otc', 'supplement', 'vaccine', 'device', 'other')),
  brand_names text[] NOT NULL DEFAULT '{}' CHECK (cardinality(brand_names) <= 50),
  aliases text[] NOT NULL DEFAULT '{}' CHECK (cardinality(aliases) <= 50),
  rxnorm_code text CHECK (rxnorm_code ~ '^[0-9]{1,10}$'),
  drug_class text CHECK (length(drug_class) <= 200),
  default_route text CHECK (default_route IN ('oral', 'sublingual', 'topical', 'injection', 'inhaled', 'nasal', 'ophthalmic',
    'otic', 'rectal', 'transdermal', 'other')),
  default_form text CHECK (length(default_form) <= 60),
  default_dose_unit text CHECK (length(default_dose_unit) <= 20),
  -- Biomarker keys this is expected to move. Not a reference: it is a statement about the medication, kept as written.
  affects_biomarkers text[] NOT NULL DEFAULT '{}' CHECK (cardinality(affects_biomarkers) <= 50),
  why_taken text NOT NULL DEFAULT '' CHECK (length(why_taken) <= 10000),
  notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 10000),
  -- Ingredients are recorded per label serving: "Serving size: six capsules" is 6 capsules.
  label_serving_count numeric CHECK (label_serving_count > 0),
  label_serving_unit text CHECK (length(label_serving_unit) <= 40),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid DEFAULT current_member_id(), deleted_at timestamptz,
  UNIQUE (household_id, id)
);
CREATE UNIQUE INDEX health_medications_key ON health_medications (household_id, key) WHERE deleted_at IS NULL;

-- What is inside a product, one row per ingredient, per label serving.
CREATE TABLE health_medication_ingredients (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  medication_id uuid NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  chemical_form text CHECK (length(chemical_form) <= 200),
  biomarker_id uuid,
  amount numeric NOT NULL CHECK (amount >= 0),
  unit text NOT NULL CHECK (length(unit) BETWEEN 1 AND 20),
  percent_dv numeric CHECK (percent_dv >= 0),
  category text CHECK (category IN ('vitamin', 'mineral', 'fatty_acid', 'amino_acid', 'botanical', 'carotenoid', 'probiotic', 'other')),
  is_active_ingredient boolean NOT NULL DEFAULT true,
  sort_order integer,
  notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 10000),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  FOREIGN KEY (household_id, medication_id) REFERENCES health_medications (household_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, biomarker_id) REFERENCES health_biomarkers (household_id, id) ON DELETE SET NULL (biomarker_id)
);
CREATE INDEX health_medication_ingredients_medication ON health_medication_ingredients (medication_id);

-- ── One person's records ──────────────────────────────────────────────────────────────
-- Each is keyed (household_id, member_id, id), so a row that points at another can only point at the same person's.

-- One collection: a blood draw, a clinic measurement, a home kit. Not a panel: one accession can carry several.
CREATE TABLE health_tests (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  member_id uuid NOT NULL,
  collected_on date NOT NULL,
  -- The local time printed on the report, with no zone: kept apart from the date on purpose.
  collected_time time,
  ordered_on date, reported_on date,
  name text CHECK (length(name) <= 200),
  performing_lab_id uuid, ordering_provider_id uuid,
  accession_number text CHECK (length(accession_number) <= 80),
  lab_ref_number text CHECK (length(lab_ref_number) <= 80),
  requisition_number text CHECK (length(requisition_number) <= 80),
  specimen_type text CHECK (specimen_type IN ('whole_blood', 'serum', 'plasma', 'urine', 'saliva', 'stool', 'tissue', 'none')),
  fasting boolean,
  source_type text NOT NULL DEFAULT 'clinical_lab' CHECK (source_type IN ('clinical_lab', 'direct_to_consumer', 'home_kit',
    'in_office', 'device', 'self_reported')),
  status text CHECK (status IN ('final', 'preliminary', 'corrected', 'amended')),
  source_document text CHECK (length(source_document) <= 300),
  source_url text CHECK (source_url ~ '^https://' AND length(source_url) <= 2000),
  notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 10000),
  visibility item_visibility NOT NULL DEFAULT 'person_and_adults',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid DEFAULT current_member_id(), deleted_at timestamptz,
  UNIQUE (household_id, id),
  UNIQUE (household_id, member_id, id),
  FOREIGN KEY (household_id, member_id) REFERENCES members (household_id, id),
  FOREIGN KEY (household_id, performing_lab_id) REFERENCES health_providers (household_id, id) ON DELETE SET NULL (performing_lab_id),
  FOREIGN KEY (household_id, ordering_provider_id) REFERENCES health_providers (household_id, id) ON DELETE SET NULL (ordering_provider_id)
);
-- Re-importing a report changes nothing: the lab's accession number names the specimen.
CREATE UNIQUE INDEX health_tests_accession ON health_tests (household_id, member_id, accession_number)
  WHERE accession_number IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX health_tests_member ON health_tests (member_id, collected_on) WHERE deleted_at IS NULL;

-- One value from one collection, with the lab's own range kept verbatim beside the parsed one.
CREATE TABLE health_results (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  member_id uuid NOT NULL,
  test_id uuid NOT NULL,
  biomarker_id uuid NOT NULL,
  panel text CHECK (length(panel) <= 200),
  value_numeric numeric,
  value_text text CHECK (length(value_text) <= 500),
  -- For a bounded result such as "<0.2": the number is the bound, not a measurement.
  comparator text CHECK (comparator IN ('lt', 'lte', 'gt', 'gte', 'eq')),
  unit text CHECK (length(unit) <= 40),
  value_canonical numeric,
  canonical_unit text CHECK (length(canonical_unit) <= 40),
  ref_low numeric, ref_high numeric,
  ref_text text CHECK (length(ref_text) <= 300),
  lab_flag text CHECK (lab_flag IN ('normal', 'high', 'low', 'critical_high', 'critical_low', 'abnormal')),
  in_lab_range boolean, in_optimal_range boolean,
  is_calculated boolean NOT NULL DEFAULT false,
  method text CHECK (length(method) <= 200),
  result_status text CHECK (result_status IN ('final', 'preliminary', 'corrected')),
  notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 10000),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  UNIQUE (household_id, member_id, id),
  CHECK (value_numeric IS NOT NULL OR value_text IS NOT NULL),
  CHECK (comparator IS NULL OR value_numeric IS NOT NULL),
  CHECK (ref_low IS NULL OR ref_high IS NULL OR ref_low <= ref_high),
  FOREIGN KEY (household_id, member_id, test_id) REFERENCES health_tests (household_id, member_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, biomarker_id) REFERENCES health_biomarkers (household_id, id)
);
CREATE INDEX health_results_test ON health_results (test_id);
CREATE INDEX health_results_trend ON health_results (member_id, biomarker_id);

-- A person's own optimal range for a marker, dated so a new target never loses the old one.
CREATE TABLE health_biomarker_targets (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  member_id uuid NOT NULL,
  biomarker_id uuid NOT NULL,
  optimal_low numeric, optimal_high numeric,
  direction text CHECK (direction IN ('in_range', 'lower_is_better', 'higher_is_better')),
  starts_on date NOT NULL, ends_on date,
  source text CHECK (length(source) <= 300),
  rationale text NOT NULL DEFAULT '' CHECK (length(rationale) <= 10000),
  notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 10000),
  visibility item_visibility NOT NULL DEFAULT 'person_and_adults',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  CHECK (optimal_low IS NOT NULL OR optimal_high IS NOT NULL),
  CHECK (optimal_low IS NULL OR optimal_high IS NULL OR optimal_low <= optimal_high),
  CHECK (ends_on IS NULL OR ends_on >= starts_on),
  EXCLUDE USING gist (member_id WITH =, biomarker_id WITH =, daterange(starts_on, ends_on, '[]') WITH &&),
  FOREIGN KEY (household_id, member_id) REFERENCES members (household_id, id),
  FOREIGN KEY (household_id, biomarker_id) REFERENCES health_biomarkers (household_id, id)
);
CREATE INDEX health_biomarker_targets_member ON health_biomarker_targets (member_id, biomarker_id);

-- One continuous period of taking one thing at one dose. A change of dose ends one course and starts the next.
CREATE TABLE health_medication_courses (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  member_id uuid NOT NULL,
  medication_id uuid NOT NULL,
  started_on date NOT NULL, ended_on date,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'superseded', 'stopped', 'paused', 'planned')),
  dose_amount numeric CHECK (dose_amount >= 0),
  dose_unit text CHECK (length(dose_unit) <= 20),
  dose_form_count numeric CHECK (dose_form_count > 0),
  frequency text CHECK (length(frequency) <= 120),
  -- Total a day, in dose_unit: what a chart sets beside a marker.
  daily_dose numeric CHECK (daily_dose >= 0),
  route text CHECK (route IN ('oral', 'sublingual', 'topical', 'injection', 'inhaled', 'nasal', 'ophthalmic', 'otic', 'rectal',
    'transdermal', 'other')),
  timing text CHECK (length(timing) <= 200),
  indication text CHECK (length(indication) <= 500),
  prescriber_id uuid,
  prescribed_on date, expires_on date,
  refills_authorized smallint CHECK (refills_authorized BETWEEN 0 AND 99),
  pharmacy text CHECK (length(pharmacy) <= 200),
  rx_number text CHECK (length(rx_number) <= 60),
  ndc_code text CHECK (ndc_code ~ '^[0-9]{4,5}-[0-9]{3,4}-[0-9]{1,2}$'),
  quantity_dispensed numeric CHECK (quantity_dispensed >= 0),
  quantity_unit text CHECK (length(quantity_unit) <= 20),
  days_supply smallint CHECK (days_supply BETWEEN 0 AND 3650),
  -- An as-needed product: its dates say it was on hand, not that it was taken every day.
  is_as_needed boolean NOT NULL DEFAULT false,
  is_self_reported boolean NOT NULL DEFAULT false,
  stop_reason text CHECK (length(stop_reason) <= 500),
  source_document text CHECK (length(source_document) <= 300),
  notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 10000),
  visibility item_visibility NOT NULL DEFAULT 'person_and_adults',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid DEFAULT current_member_id(), deleted_at timestamptz,
  UNIQUE (household_id, id),
  UNIQUE (household_id, member_id, id),
  CHECK (ended_on IS NULL OR ended_on >= started_on),
  FOREIGN KEY (household_id, member_id) REFERENCES members (household_id, id),
  FOREIGN KEY (household_id, medication_id) REFERENCES health_medications (household_id, id),
  FOREIGN KEY (household_id, prescriber_id) REFERENCES health_providers (household_id, id) ON DELETE SET NULL (prescriber_id)
);
CREATE INDEX health_medication_courses_member ON health_medication_courses (member_id, started_on) WHERE deleted_at IS NULL;

-- Glasses and contact lens prescriptions, one row per eye per exam.
CREATE TABLE health_vision_prescriptions (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  member_id uuid NOT NULL,
  eye text NOT NULL CHECK (eye IN ('right', 'left')),
  examined_on date NOT NULL, expires_on date,
  rx_type text NOT NULL DEFAULT 'spectacles' CHECK (rx_type IN ('spectacles', 'contact_lens', 'reading', 'computer', 'safety', 'other')),
  purpose text CHECK (length(purpose) <= 120),
  sphere numeric CHECK (sphere BETWEEN -30 AND 30),
  cylinder numeric CHECK (cylinder BETWEEN -15 AND 15),
  axis smallint CHECK (axis BETWEEN 1 AND 180),
  add_power numeric CHECK (add_power BETWEEN 0 AND 5),
  add_power_2 numeric CHECK (add_power_2 BETWEEN 0 AND 5),
  prism_horizontal numeric CHECK (prism_horizontal BETWEEN 0 AND 30), base_horizontal text CHECK (base_horizontal IN ('in', 'out')),
  prism_vertical numeric CHECK (prism_vertical BETWEEN 0 AND 30), base_vertical text CHECK (base_vertical IN ('up', 'down')),
  pd_distance numeric CHECK (pd_distance BETWEEN 10 AND 90), pd_near numeric CHECK (pd_near BETWEEN 10 AND 90),
  provider_id uuid,
  prescriber_name text CHECK (length(prescriber_name) <= 200),
  prescriber_license text CHECK (length(prescriber_license) <= 60),
  instructions text NOT NULL DEFAULT '' CHECK (length(instructions) <= 10000),
  source_document text CHECK (length(source_document) <= 300),
  notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 10000),
  visibility item_visibility NOT NULL DEFAULT 'person_and_adults',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid DEFAULT current_member_id(), deleted_at timestamptz,
  UNIQUE (household_id, id),
  UNIQUE (household_id, member_id, id),
  CHECK (axis IS NULL OR cylinder IS NOT NULL),
  CHECK ((prism_horizontal IS NULL) = (base_horizontal IS NULL) AND (prism_vertical IS NULL) = (base_vertical IS NULL)),
  FOREIGN KEY (household_id, member_id) REFERENCES members (household_id, id),
  FOREIGN KEY (household_id, provider_id) REFERENCES health_providers (household_id, id) ON DELETE SET NULL (provider_id)
);
CREATE INDEX health_vision_prescriptions_member ON health_vision_prescriptions (member_id, examined_on) WHERE deleted_at IS NULL;

-- A diagnosis or ongoing problem, with when it started and, if it did, ended.
CREATE TABLE health_conditions (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  member_id uuid NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'managed', 'resolved', 'watching')),
  diagnosed_on date, resolved_on date,
  icd10_code text CHECK (icd10_code ~ '^[A-Z][0-9][0-9A-Z](\.[0-9A-Z]{1,4})?$'),
  provider_id uuid,
  notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 10000),
  visibility item_visibility NOT NULL DEFAULT 'person_and_adults',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid DEFAULT current_member_id(), deleted_at timestamptz,
  UNIQUE (household_id, id),
  CHECK (resolved_on IS NULL OR diagnosed_on IS NULL OR resolved_on >= diagnosed_on),
  FOREIGN KEY (household_id, member_id) REFERENCES members (household_id, id),
  FOREIGN KEY (household_id, provider_id) REFERENCES health_providers (household_id, id) ON DELETE SET NULL (provider_id)
);

-- A dated note about one record, or about nothing in particular. A question for the doctor with its status is the
-- useful pair: it turns scattered thoughts into a list for the next appointment.
CREATE TABLE health_notes (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  member_id uuid NOT NULL,
  noted_on date NOT NULL,
  note_type text NOT NULL DEFAULT 'observation' CHECK (note_type IN ('observation', 'symptom', 'side_effect', 'question_for_doctor',
    'answer_from_doctor', 'decision', 'adherence', 'lifestyle_change', 'source_excerpt', 'reminder', 'other')),
  title text CHECK (length(title) <= 200),
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 20000),
  biomarker_id uuid, test_id uuid, result_id uuid, medication_id uuid, medication_course_id uuid,
  vision_prescription_id uuid, provider_id uuid,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'resolved', 'archived')),
  follow_up_on date,
  tags text[] NOT NULL DEFAULT '{}' CHECK (cardinality(tags) <= 20),
  source_document text CHECK (length(source_document) <= 300),
  is_self_reported boolean NOT NULL DEFAULT false,
  visibility item_visibility NOT NULL DEFAULT 'person_and_adults',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid DEFAULT current_member_id(), deleted_at timestamptz,
  UNIQUE (household_id, id),
  CHECK (num_nonnulls(biomarker_id, test_id, result_id, medication_id, medication_course_id, vision_prescription_id, provider_id) <= 1),
  FOREIGN KEY (household_id, member_id) REFERENCES members (household_id, id),
  FOREIGN KEY (household_id, biomarker_id) REFERENCES health_biomarkers (household_id, id) ON DELETE SET NULL (biomarker_id),
  FOREIGN KEY (household_id, member_id, test_id) REFERENCES health_tests (household_id, member_id, id) ON DELETE SET NULL (test_id),
  FOREIGN KEY (household_id, member_id, result_id) REFERENCES health_results (household_id, member_id, id) ON DELETE SET NULL (result_id),
  FOREIGN KEY (household_id, medication_id) REFERENCES health_medications (household_id, id) ON DELETE SET NULL (medication_id),
  FOREIGN KEY (household_id, member_id, medication_course_id) REFERENCES health_medication_courses (household_id, member_id, id)
    ON DELETE SET NULL (medication_course_id),
  FOREIGN KEY (household_id, member_id, vision_prescription_id) REFERENCES health_vision_prescriptions (household_id, member_id, id)
    ON DELETE SET NULL (vision_prescription_id),
  FOREIGN KEY (household_id, provider_id) REFERENCES health_providers (household_id, id) ON DELETE SET NULL (provider_id)
);
CREATE INDEX health_notes_member ON health_notes (member_id, noted_on) WHERE deleted_at IS NULL;

-- The reports and scans behind the records. The file is kept here, sealed with a key of its own like any other, and
-- not in Documents: it shows by Health's rules, never by a folder's.
CREATE TABLE health_documents (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  member_id uuid NOT NULL,
  document_type text NOT NULL CHECK (document_type IN ('lab_report', 'eye_exam', 'medication_label', 'imaging', 'visit_summary',
    'insurance', 'other')),
  dated_on date,
  title text CHECK (length(title) <= 200),
  panel_name text CHECK (length(panel_name) <= 100),
  source_document text CHECK (length(source_document) <= 300),
  test_id uuid, vision_prescription_id uuid, medication_course_id uuid,
  is_primary boolean NOT NULL DEFAULT false,
  notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 10000),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  mime text NOT NULL, size_bytes bigint NOT NULL CHECK (size_bytes >= 0),
  storage_key text NOT NULL UNIQUE, key_sealed text NOT NULL,
  visibility item_visibility NOT NULL DEFAULT 'person_and_adults',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid DEFAULT current_member_id(), deleted_at timestamptz,
  UNIQUE (household_id, id),
  CHECK (num_nonnulls(test_id, vision_prescription_id, medication_course_id) <= 1),
  FOREIGN KEY (household_id, member_id) REFERENCES members (household_id, id),
  FOREIGN KEY (household_id, member_id, test_id) REFERENCES health_tests (household_id, member_id, id) ON DELETE SET NULL (test_id),
  FOREIGN KEY (household_id, member_id, vision_prescription_id) REFERENCES health_vision_prescriptions (household_id, member_id, id)
    ON DELETE SET NULL (vision_prescription_id),
  FOREIGN KEY (household_id, member_id, medication_course_id) REFERENCES health_medication_courses (household_id, member_id, id)
    ON DELETE SET NULL (medication_course_id)
);
CREATE INDEX health_documents_member ON health_documents (member_id, dated_on) WHERE deleted_at IS NULL;

-- What names a record, so its page finds them, and deleting it (or retention) never scans a whole table.
CREATE INDEX health_providers_contact ON health_providers (contact_id) WHERE contact_id IS NOT NULL;
CREATE INDEX health_medication_ingredients_biomarker ON health_medication_ingredients (biomarker_id) WHERE biomarker_id IS NOT NULL;
CREATE INDEX health_tests_performing_lab ON health_tests (performing_lab_id) WHERE performing_lab_id IS NOT NULL;
CREATE INDEX health_tests_ordering_provider ON health_tests (ordering_provider_id) WHERE ordering_provider_id IS NOT NULL;
CREATE INDEX health_results_biomarker ON health_results (biomarker_id);
CREATE INDEX health_biomarker_targets_biomarker ON health_biomarker_targets (biomarker_id);
CREATE INDEX health_medication_courses_medication ON health_medication_courses (medication_id);
CREATE INDEX health_medication_courses_prescriber ON health_medication_courses (prescriber_id) WHERE prescriber_id IS NOT NULL;
CREATE INDEX health_vision_prescriptions_provider ON health_vision_prescriptions (provider_id) WHERE provider_id IS NOT NULL;
CREATE INDEX health_conditions_provider ON health_conditions (provider_id) WHERE provider_id IS NOT NULL;
CREATE INDEX health_notes_biomarker ON health_notes (biomarker_id) WHERE biomarker_id IS NOT NULL;
CREATE INDEX health_notes_test ON health_notes (test_id) WHERE test_id IS NOT NULL;
CREATE INDEX health_notes_result ON health_notes (result_id) WHERE result_id IS NOT NULL;
CREATE INDEX health_notes_medication ON health_notes (medication_id) WHERE medication_id IS NOT NULL;
CREATE INDEX health_notes_medication_course ON health_notes (medication_course_id) WHERE medication_course_id IS NOT NULL;
CREATE INDEX health_notes_vision_prescription ON health_notes (vision_prescription_id) WHERE vision_prescription_id IS NOT NULL;
CREATE INDEX health_notes_provider ON health_notes (provider_id) WHERE provider_id IS NOT NULL;
CREATE INDEX health_documents_test ON health_documents (test_id) WHERE test_id IS NOT NULL;
CREATE INDEX health_documents_vision_prescription ON health_documents (vision_prescription_id) WHERE vision_prescription_id IS NOT NULL;
CREATE INDEX health_documents_medication_course ON health_documents (medication_course_id) WHERE medication_course_id IS NOT NULL;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['health_providers','health_loinc','health_biomarkers','health_medications','health_medication_ingredients',
    'health_tests','health_results','health_biomarker_targets','health_medication_courses','health_vision_prescriptions',
    'health_conditions','health_notes','health_documents'] LOOP
    EXECUTE format('CREATE TRIGGER touch BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION touch_updated_at()', t);
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY system_jobs ON %I USING (is_system() AND household_id = current_household_id()) WITH CHECK (is_system() AND household_id = current_household_id())', t);
  END LOOP;
  -- Anyone who may change Health adds a provider (a Teen adds their own dentist), and changes the ones they added;
  -- the rest, and every delete, are for whoever keeps the catalogues. A link to a contact the writer can't see would
  -- tell them it exists.
  EXECUTE 'CREATE POLICY read ON health_providers FOR SELECT USING (in_household(household_id) AND access_to(''health'') <> ''none'')';
  EXECUTE 'CREATE POLICY add ON health_providers FOR INSERT WITH CHECK (in_household(household_id) AND can_change(''health'')
    AND (contact_id IS NULL OR EXISTS (SELECT 1 FROM contacts c WHERE c.id = contact_id)))';
  EXECUTE 'CREATE POLICY change ON health_providers FOR UPDATE
    USING (in_household(household_id) AND can_change(''health'') AND (keeps_health_lists() OR created_by = current_member_id()))
    WITH CHECK (in_household(household_id) AND can_change(''health'') AND (keeps_health_lists() OR created_by = current_member_id())
      AND (contact_id IS NULL OR EXISTS (SELECT 1 FROM contacts c WHERE c.id = contact_id)))';
  EXECUTE 'CREATE POLICY remove ON health_providers FOR DELETE USING (in_household(household_id) AND keeps_health_lists())';
  FOREACH t IN ARRAY ARRAY['health_loinc','health_biomarkers','health_medications','health_medication_ingredients'] LOOP
    EXECUTE format('CREATE POLICY read ON %I FOR SELECT USING (in_household(household_id) AND access_to(''health'') <> ''none'')', t);
    EXECUTE format('CREATE POLICY write ON %I USING (in_household(household_id) AND keeps_health_lists())', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['health_tests','health_biomarker_targets','health_medication_courses','health_vision_prescriptions',
    'health_conditions','health_notes','health_documents'] LOOP
    EXECUTE format('CREATE POLICY read ON %I FOR SELECT USING (in_household(household_id) AND can_see_health(member_id, visibility))', t);
    EXECUTE format('CREATE POLICY write ON %I USING (in_household(household_id) AND can_change_health(member_id, visibility))', t);
  END LOOP;
END $$;
-- A result shows and changes with its collection.
CREATE POLICY read ON health_results FOR SELECT USING (in_household(household_id)
  AND EXISTS (SELECT 1 FROM health_tests t WHERE t.id = test_id AND t.member_id = health_results.member_id));
CREATE POLICY write ON health_results USING (in_household(household_id) AND EXISTS (SELECT 1 FROM health_tests t
  WHERE t.id = test_id AND t.member_id = health_results.member_id AND can_change_health(t.member_id, t.visibility)));
