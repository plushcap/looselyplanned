-- A person's insurance cards: what each says, front and back, with a photo of each side. A card is one of the person's
-- health records and shows by Health's rules. It is added from their page in Family or from Health, and shows on both.
CREATE TABLE health_insurance (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  member_id uuid NOT NULL,
  kind text NOT NULL DEFAULT 'medical' CHECK (kind IN ('medical', 'dental', 'vision', 'prescription', 'other')),
  insurer text NOT NULL CHECK (length(insurer) BETWEEN 1 AND 200),
  group_name text CHECK (length(group_name) <= 200),
  plan_name text CHECK (length(plan_name) <= 200),
  network text CHECK (length(network) <= 200),
  -- As printed on the card. The number says who someone is, so it is sealed to this row, as an ID's is.
  member_name text CHECK (length(member_name) <= 200),
  member_prefix text CHECK (length(member_prefix) <= 20),
  member_number_sealed text,
  member_suffix text CHECK (length(member_suffix) <= 20),
  group_number text CHECK (length(group_number) <= 60),
  plan_code text CHECK (length(plan_code) <= 60),
  rx_group text CHECK (length(rx_group) <= 60),
  rx_bin text CHECK (length(rx_bin) <= 60),
  rx_pcn text CHECK (length(rx_pcn) <= 60),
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
  printed_on date,
  notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 10000),
  -- The photos are health files of the same person, and always show to whoever sees the card.
  front_document_id uuid, back_document_id uuid,
  visibility item_visibility NOT NULL DEFAULT 'person_and_adults',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid DEFAULT current_member_id(), deleted_at timestamptz,
  UNIQUE (household_id, id),
  CHECK (front_document_id <> back_document_id),
  FOREIGN KEY (household_id, member_id) REFERENCES members (household_id, id),
  FOREIGN KEY (household_id, member_id, front_document_id) REFERENCES health_documents (household_id, member_id, id)
    ON DELETE SET NULL (front_document_id),
  FOREIGN KEY (household_id, member_id, back_document_id) REFERENCES health_documents (household_id, member_id, id)
    ON DELETE SET NULL (back_document_id)
);
CREATE INDEX health_insurance_member ON health_insurance (member_id) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX health_insurance_front ON health_insurance (front_document_id) WHERE front_document_id IS NOT NULL;
CREATE UNIQUE INDEX health_insurance_back ON health_insurance (back_document_id) WHERE back_document_id IS NOT NULL;

CREATE TRIGGER touch BEFORE UPDATE ON health_insurance FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
ALTER TABLE health_insurance ENABLE ROW LEVEL SECURITY;
ALTER TABLE health_insurance FORCE ROW LEVEL SECURITY;
CREATE POLICY system_jobs ON health_insurance USING (is_system() AND household_id = current_household_id())
  WITH CHECK (is_system() AND household_id = current_household_id());
CREATE POLICY read ON health_insurance FOR SELECT
  USING (in_household(household_id) AND can_see_health(member_id, visibility));
CREATE POLICY write_insert ON health_insurance FOR INSERT
  WITH CHECK (in_household(household_id) AND can_change_health(member_id, visibility));
CREATE POLICY write_update ON health_insurance FOR UPDATE
  USING (in_household(household_id) AND can_change_health(member_id, visibility))
  WITH CHECK (in_household(household_id) AND can_change_health(member_id, visibility));
CREATE POLICY write_delete ON health_insurance FOR DELETE
  USING (in_household(household_id) AND can_change_health(member_id, visibility));
