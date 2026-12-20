-- Contacts become a full address book: people and organizations, every way to reach them, structured addresses, job
-- history, households, relationships, dated notes and attached documents. The shape follows a proven address-book
-- model, fitted to this schema: household_id is the tenant, a contact's visibility decides who sees everything hung off
-- it, and child rows are removed outright rather than soft-deleted.

-- ── Catalogues shared by the household's contacts ────────────────────────────────────

-- A group of contacts who share an address and get one card. Its mailing address is a contact_addresses row.
CREATE TABLE contact_households (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  key text NOT NULL CHECK (key ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(key) <= 80),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  sort_name text CHECK (length(sort_name) <= 120),
  card_list boolean NOT NULL DEFAULT false,
  notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  UNIQUE (household_id, key)
);

-- The tag catalogue. contacts.tags holds these keys: nothing references this table, so a tag filter stays on one table.
CREATE TABLE contact_tags (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  key text NOT NULL CHECK (key ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(key) <= 40),
  label text NOT NULL CHECK (length(label) BETWEEN 1 AND 40),
  description text NOT NULL DEFAULT '',
  color text CHECK (color IN ('gray', 'red', 'orange', 'yellow', 'green', 'teal', 'blue', 'violet', 'pink')),
  sort_order integer,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  UNIQUE (household_id, key)
);

-- The kinds of relationship. inverse_key lets one stored row read from both ends: "Jim is the parent of Josh" is one
-- row, and "Josh is the child of Jim" is derived. A symmetric kind is its own inverse.
CREATE TABLE contact_relationship_types (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  key text NOT NULL CHECK (key ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(key) <= 40),
  label text NOT NULL CHECK (length(label) BETWEEN 1 AND 60),
  inverse_key text NOT NULL CHECK (inverse_key ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(inverse_key) <= 40),
  is_symmetric boolean NOT NULL DEFAULT false,
  category text CHECK (category IN ('family', 'household', 'professional', 'social', 'service')),
  description text NOT NULL DEFAULT '',
  sort_order integer,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  UNIQUE (household_id, key),
  CHECK (NOT is_symmetric OR inverse_key = key)
);

-- ── The contact itself ───────────────────────────────────────────────────────────────

-- No household had contacts yet, so the old one-row shape is replaced rather than copied across.
ALTER TABLE contacts RENAME COLUMN name TO display_name;
ALTER TABLE contacts DROP COLUMN category, DROP COLUMN detail, DROP COLUMN phones, DROP COLUMN emails, DROP COLUMN address;
ALTER TABLE contacts
  -- A stable handle for imports and agents, made from the name when a contact is added. It never changes.
  ADD COLUMN key text NOT NULL CHECK (key ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(key) <= 80),
  ADD COLUMN kind text NOT NULL DEFAULT 'person' CHECK (kind IN ('person', 'organization')),
  ADD COLUMN first_name text CHECK (length(first_name) <= 80),
  ADD COLUMN middle_name text CHECK (length(middle_name) <= 80),
  ADD COLUMN last_name text CHECK (length(last_name) <= 80),
  ADD COLUMN prefix text CHECK (length(prefix) <= 20),
  ADD COLUMN suffix text CHECK (length(suffix) <= 20),
  ADD COLUMN nickname text CHECK (length(nickname) <= 80),
  ADD COLUMN tags text[] NOT NULL DEFAULT '{}' CHECK (cardinality(tags) <= 20),
  ADD COLUMN is_favorite boolean NOT NULL DEFAULT false,
  -- archived retires a contact without deleting it. merged: this row lost a merge, and merged_into_id is the winner.
  ADD COLUMN status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived', 'merged')),
  ADD COLUMN source text NOT NULL DEFAULT 'manual' CHECK (source IN ('google-contacts', 'linkedin', 'manual', 'import')),
  ADD COLUMN source_ref text CHECK (length(source_ref) <= 200),
  ADD COLUMN contact_household_id uuid,
  -- The family member this contact is, for the few who are both.
  ADD COLUMN member_id uuid,
  ADD COLUMN merged_into_id uuid,
  ADD CONSTRAINT contacts_merged CHECK ((status = 'merged') = (merged_into_id IS NOT NULL) AND merged_into_id IS DISTINCT FROM id),
  ADD FOREIGN KEY (household_id, contact_household_id) REFERENCES contact_households (household_id, id)
    ON DELETE SET NULL (contact_household_id),
  ADD FOREIGN KEY (household_id, member_id) REFERENCES members (household_id, id) ON DELETE SET NULL (member_id),
  -- A family member's card is one everyone shares, so it can't hide that it exists.
  ADD CONSTRAINT contacts_member_shared CHECK (member_id IS NULL OR visibility = 'everyone'),
  -- A merged contact goes when the one it was merged into is purged: everything it had moved there.
  ADD FOREIGN KEY (household_id, merged_into_id) REFERENCES contacts (household_id, id) ON DELETE CASCADE;
-- A merged contact keeps its key, so nothing else can take it and the merge stays traceable. A private contact's key is
-- unique among its owner's, so a taken key never tells anyone that a contact they can't see exists.
CREATE UNIQUE INDEX contacts_key ON contacts (household_id, key) WHERE deleted_at IS NULL AND visibility = 'everyone';
CREATE UNIQUE INDEX contacts_private_key ON contacts (household_id, owner_id, key)
  WHERE deleted_at IS NULL AND visibility = 'only_me';
CREATE UNIQUE INDEX contacts_member ON contacts (household_id, member_id) WHERE deleted_at IS NULL;
CREATE INDEX contacts_tags ON contacts USING gin (tags);
CREATE INDEX contacts_contact_household ON contacts (contact_household_id);

-- ── What hangs off a contact ─────────────────────────────────────────────────────────

-- One row for each way to reach someone: adding Signal is a choice of kind, never a new column.
CREATE TABLE contact_methods (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  contact_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('phone', 'email', 'url', 'social', 'messaging', 'other')),
  label text NOT NULL DEFAULT '' CHECK (length(label) <= 40),
  value text NOT NULL CHECK (length(value) BETWEEN 1 AND 500),
  -- What lookups and duplicates go by: digits with a leading + for phones, lower case for email.
  value_normalized text NOT NULL CHECK (length(value_normalized) <= 500),
  is_primary boolean NOT NULL DEFAULT false,
  sort_order integer,
  notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  UNIQUE (contact_id, kind, value_normalized),
  FOREIGN KEY (household_id, contact_id) REFERENCES contacts (household_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX contact_methods_primary ON contact_methods (contact_id, kind) WHERE is_primary;
CREATE INDEX contact_methods_value ON contact_methods (household_id, value_normalized);

-- A postal address belongs to exactly one contact or one household: a family's mailing address is the household's.
CREATE TABLE contact_addresses (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  contact_id uuid, contact_household_id uuid,
  label text NOT NULL DEFAULT '' CHECK (length(label) <= 40),
  street text NOT NULL DEFAULT '' CHECK (length(street) <= 200),
  extended text NOT NULL DEFAULT '' CHECK (length(extended) <= 200),
  po_box text NOT NULL DEFAULT '' CHECK (length(po_box) <= 40),
  city text NOT NULL DEFAULT '' CHECK (length(city) <= 100),
  -- A postal code for the region, such as SC. Upper case.
  region text NOT NULL DEFAULT '' CHECK (length(region) <= 40),
  postal_code text NOT NULL DEFAULT '' CHECK (length(postal_code) <= 20),
  -- ISO 3166 two-letter code, such as US.
  country text CHECK (country ~ '^[A-Z]{2}$'),
  formatted text NOT NULL DEFAULT '' CHECK (length(formatted) <= 1000),
  is_primary boolean NOT NULL DEFAULT false,
  is_mailing boolean NOT NULL DEFAULT false,
  notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  CHECK (num_nonnulls(contact_id, contact_household_id) = 1),
  FOREIGN KEY (household_id, contact_id) REFERENCES contacts (household_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, contact_household_id) REFERENCES contact_households (household_id, id) ON DELETE CASCADE
);
CREATE INDEX contact_addresses_contact ON contact_addresses (contact_id);
CREATE INDEX contact_addresses_household ON contact_addresses (contact_household_id);

-- Job history: one row for each continuous role at one organization. A promotion ends one row and starts another.
-- The current employer is read from here (contact_directory), never stored on the contact.
CREATE TABLE contact_employment (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  contact_id uuid NOT NULL,
  -- A contact whose kind is organization: checked by the trigger below.
  organization_id uuid NOT NULL,
  job_title text NOT NULL DEFAULT '' CHECK (length(job_title) <= 120),
  department text NOT NULL DEFAULT '' CHECK (length(department) <= 120),
  employment_type text CHECK (employment_type IN ('full-time', 'part-time', 'contract', 'internship', 'self-employed',
    'volunteer', 'board', 'other')),
  location text NOT NULL DEFAULT '' CHECK (length(location) <= 120),
  started_on date, ended_on date,
  -- A missing end date means either still there or left on a day nobody knows: this tells them apart.
  is_current boolean NOT NULL DEFAULT true,
  description text NOT NULL DEFAULT '',
  source text NOT NULL DEFAULT 'manual' CHECK (source IN ('google-contacts', 'linkedin', 'manual', 'conversation')),
  source_url text CHECK (source_url ~ '^https?://' AND length(source_url) <= 2000),
  notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  CHECK (NOT (is_current AND ended_on IS NOT NULL)),
  CHECK (ended_on IS NULL OR started_on IS NULL OR ended_on >= started_on),
  CHECK (contact_id <> organization_id),
  FOREIGN KEY (household_id, contact_id) REFERENCES contacts (household_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, organization_id) REFERENCES contacts (household_id, id) ON DELETE CASCADE
);
CREATE INDEX contact_employment_contact ON contact_employment (contact_id);
CREATE INDEX contact_employment_organization ON contact_employment (organization_id);

-- A file from Documents attached to a contact, or only where one was found when the file itself isn't kept.
-- The contact's photo stays on the contact (photo_key), so there is no avatar kind here.
CREATE TABLE contact_documents (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  contact_id uuid NOT NULL,
  document_id uuid,
  kind text NOT NULL CHECK (kind IN ('business-card', 'correspondence', 'document', 'other')),
  title text NOT NULL DEFAULT '' CHECK (length(title) <= 200),
  is_primary boolean NOT NULL DEFAULT false,
  captured_on date,
  source_url text CHECK (source_url ~ '^https?://' AND length(source_url) <= 2000),
  notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  UNIQUE (contact_id, document_id),
  CHECK (document_id IS NOT NULL OR source_url IS NOT NULL),
  FOREIGN KEY (household_id, contact_id) REFERENCES contacts (household_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, document_id) REFERENCES documents (household_id, id) ON DELETE CASCADE
);
CREATE INDEX contact_documents_document ON contact_documents (document_id);

-- A dated log for each contact. contacts.notes says what a contact is; these pile up over time.
CREATE TABLE contact_notes (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  contact_id uuid NOT NULL,
  noted_on date NOT NULL,
  note_type text NOT NULL DEFAULT 'general' CHECK (note_type IN ('general', 'interaction', 'gift-idea', 'follow-up', 'other')),
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 10000),
  follow_up_on date,
  -- Only means something for a follow-up.
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  created_by uuid DEFAULT current_member_id(),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  FOREIGN KEY (household_id, contact_id) REFERENCES contacts (household_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, created_by) REFERENCES members (household_id, id) ON DELETE SET NULL (created_by)
);
CREATE INDEX contact_notes_contact ON contact_notes (contact_id, noted_on);

-- One row for each fact, in the direction it was said: "<from> is the <type> <to>". The other reading is derived from
-- the type's inverse_key, never stored, so the two can't disagree.
CREATE TABLE contact_relationships (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  from_contact_id uuid NOT NULL, to_contact_id uuid NOT NULL, type_id uuid NOT NULL,
  started_on date, ended_on date,
  notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  UNIQUE (from_contact_id, to_contact_id, type_id),
  CHECK (from_contact_id <> to_contact_id),
  CHECK (ended_on IS NULL OR started_on IS NULL OR ended_on >= started_on),
  FOREIGN KEY (household_id, from_contact_id) REFERENCES contacts (household_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, to_contact_id) REFERENCES contacts (household_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, type_id) REFERENCES contact_relationship_types (household_id, id) ON DELETE CASCADE
);
CREATE INDEX contact_relationships_to ON contact_relationships (to_contact_id);
CREATE INDEX contact_relationships_type ON contact_relationships (type_id);

-- Important dates take the address book's kinds, and can be kept without any reminder.
ALTER TABLE contact_dates DROP CONSTRAINT contact_dates_kind_check;
ALTER TABLE contact_dates ADD CONSTRAINT contact_dates_kind_check
  CHECK (kind IN ('birthday', 'anniversary', 'death', 'work-anniversary', 'met-on', 'other'));
ALTER TABLE contact_dates RENAME COLUMN remind_days_before TO notify_days_before;
ALTER TABLE contact_dates ADD COLUMN notify boolean NOT NULL DEFAULT true, ADD COLUMN notes text NOT NULL DEFAULT '';

-- An employer must be an organization, and must stay one while anyone works there. This trigger sees only what the
-- person changing it sees, so contacts.update also asks, elevated, before an organization stops being one.
CREATE FUNCTION check_employer() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'contact_employment' THEN
    IF NOT EXISTS (SELECT 1 FROM contacts WHERE id = NEW.organization_id AND kind = 'organization') THEN
      RAISE EXCEPTION 'An employer must be an organization' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.kind <> 'organization' AND OLD.kind = 'organization'
    AND EXISTS (SELECT 1 FROM contact_employment WHERE organization_id = NEW.id) THEN
    RAISE EXCEPTION 'People work at this organization' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER check_employer BEFORE INSERT OR UPDATE OF organization_id ON contact_employment
  FOR EACH ROW EXECUTE FUNCTION check_employer();
CREATE TRIGGER check_employer BEFORE UPDATE OF kind ON contacts FOR EACH ROW EXECUTE FUNCTION check_employer();

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['contact_households','contact_tags','contact_relationship_types','contact_methods',
    'contact_addresses','contact_employment','contact_documents','contact_notes','contact_relationships'] LOOP
    EXECUTE format('CREATE TRIGGER touch BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION touch_updated_at()', t);
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY system_jobs ON %I USING (is_system() AND household_id = current_household_id()) WITH CHECK (is_system() AND household_id = current_household_id())', t);
  END LOOP;
END $$;

-- ── Who sees what ────────────────────────────────────────────────────────────────────

-- The catalogues are the household's: anyone with contacts sees them, and whoever may change shared contacts keeps them.
CREATE FUNCTION sees_contacts() RETURNS boolean LANGUAGE sql STABLE
  RETURN access_to('shared_contacts') IN ('all', 'view') OR access_to('private_contacts') = 'own';
CREATE FUNCTION keeps_contact_lists() RETURNS boolean LANGUAGE sql STABLE
  RETURN access_to('shared_contacts') = 'all' AND can_change('shared_contacts');
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['contact_households','contact_tags','contact_relationship_types'] LOOP
    EXECUTE format('CREATE POLICY read ON %I FOR SELECT USING (in_household(household_id) AND sees_contacts())', t);
    EXECUTE format('CREATE POLICY write ON %I USING (in_household(household_id) AND sees_contacts() AND keeps_contact_lists())', t);
  END LOOP;
END $$;

-- Everything on a contact shows when the contact does, and changes when the contact may. A row that points at a second
-- contact (an employer, the other end of a relationship) shows only to someone who sees both: a private contact's
-- existence never leaks through someone else's job or family.
CREATE POLICY read ON contact_methods FOR SELECT USING (in_household(household_id) AND EXISTS (SELECT 1 FROM contacts c WHERE c.id = contact_id));
CREATE POLICY write ON contact_methods USING (in_household(household_id) AND can_change_contact(contact_id));
CREATE POLICY read ON contact_notes FOR SELECT USING (in_household(household_id) AND EXISTS (SELECT 1 FROM contacts c WHERE c.id = contact_id));
CREATE POLICY write ON contact_notes USING (in_household(household_id) AND can_change_contact(contact_id));
CREATE POLICY read ON contact_employment FOR SELECT USING (in_household(household_id)
  AND EXISTS (SELECT 1 FROM contacts c WHERE c.id = contact_id) AND EXISTS (SELECT 1 FROM contacts o WHERE o.id = organization_id));
CREATE POLICY write ON contact_employment USING (in_household(household_id)
  AND can_change_contact(contact_id) AND EXISTS (SELECT 1 FROM contacts o WHERE o.id = organization_id));
CREATE POLICY read ON contact_relationships FOR SELECT USING (in_household(household_id)
  AND EXISTS (SELECT 1 FROM contacts c WHERE c.id = from_contact_id) AND EXISTS (SELECT 1 FROM contacts c WHERE c.id = to_contact_id));
CREATE POLICY write ON contact_relationships USING (in_household(household_id)
  AND can_change_contact(from_contact_id) AND EXISTS (SELECT 1 FROM contacts c WHERE c.id = to_contact_id));
CREATE POLICY read ON contact_documents FOR SELECT USING (in_household(household_id) AND EXISTS (SELECT 1 FROM contacts c WHERE c.id = contact_id)
  AND (document_id IS NULL OR EXISTS (SELECT 1 FROM documents d WHERE d.id = document_id AND d.deleted_at IS NULL)));
CREATE POLICY write ON contact_documents USING (in_household(household_id) AND can_change_contact(contact_id)
  AND (document_id IS NULL OR EXISTS (SELECT 1 FROM documents d WHERE d.id = document_id AND d.deleted_at IS NULL)));
CREATE POLICY read ON contact_addresses FOR SELECT USING (in_household(household_id) AND (
  EXISTS (SELECT 1 FROM contacts c WHERE c.id = contact_id)
  OR (sees_contacts() AND EXISTS (SELECT 1 FROM contact_households h WHERE h.id = contact_household_id))));
CREATE POLICY write ON contact_addresses USING (in_household(household_id) AND (
  (contact_id IS NOT NULL AND can_change_contact(contact_id))
  OR (contact_household_id IS NOT NULL AND keeps_contact_lists() AND EXISTS (SELECT 1 FROM contact_households h WHERE h.id = contact_household_id))));

-- One flat row for each active contact, for lists and lookups. It reads with the caller's rights, so it shows only the
-- contacts, jobs, ways to reach and addresses its reader may see.
CREATE VIEW contact_directory WITH (security_invoker = true) AS
SELECT c.id, c.key, c.display_name, c.kind, c.tags, c.is_favorite, c.visibility, c.nickname,
       c.photo_key IS NOT NULL AS has_photo,
       (SELECT o.display_name FROM contact_employment e JOIN contacts o ON o.id = e.organization_id AND o.deleted_at IS NULL
         WHERE e.contact_id = c.id AND e.is_current ORDER BY e.created_at LIMIT 1) AS employer,
       (SELECT nullif(e.job_title, '') FROM contact_employment e
         WHERE e.contact_id = c.id AND e.is_current AND e.job_title <> '' ORDER BY e.created_at LIMIT 1) AS job_title,
       (SELECT m.value FROM contact_methods m WHERE m.contact_id = c.id AND m.kind = 'phone'
         ORDER BY m.is_primary DESC, m.sort_order NULLS LAST, m.created_at LIMIT 1) AS phone,
       (SELECT m.value FROM contact_methods m WHERE m.contact_id = c.id AND m.kind = 'email'
         ORDER BY m.is_primary DESC, m.sort_order NULLS LAST, m.created_at LIMIT 1) AS email,
       (SELECT nullif(a.city, '') FROM contact_addresses a WHERE a.contact_id = c.id AND a.city <> ''
         ORDER BY a.is_primary DESC, a.created_at LIMIT 1) AS city,
       h.name AS household,
       (SELECT count(*) FROM contact_methods m WHERE m.contact_id = c.id)::integer AS method_count
FROM contacts c
LEFT JOIN contact_households h ON h.id = c.contact_household_id
WHERE c.deleted_at IS NULL AND c.status = 'active';

-- The tags and relationship kinds every household starts with. New households get the same from the server.
INSERT INTO contact_tags (household_id, key, label, sort_order)
SELECT h.id, t.key, t.label, t.sort_order FROM households h CROSS JOIN (VALUES
  ('family', 'Family', 10), ('friends', 'Friends', 20), ('neighbors', 'Neighbors', 30), ('work', 'Work', 40),
  ('school', 'School', 50), ('medical', 'Medical', 60), ('home-services', 'Home services', 70)
) t(key, label, sort_order);
INSERT INTO contact_relationship_types (household_id, key, label, inverse_key, is_symmetric, category, sort_order)
SELECT h.id, t.key, t.label, t.inverse_key, t.key = t.inverse_key, t.category, t.sort_order
FROM households h CROSS JOIN (VALUES
  ('parent-of', 'Parent of', 'child-of', 'family', 10), ('child-of', 'Child of', 'parent-of', 'family', 20),
  ('sibling-of', 'Sibling of', 'sibling-of', 'family', 30), ('spouse-of', 'Spouse of', 'spouse-of', 'family', 40),
  ('partner-of', 'Partner of', 'partner-of', 'family', 50), ('grandparent-of', 'Grandparent of', 'grandchild-of', 'family', 60),
  ('grandchild-of', 'Grandchild of', 'grandparent-of', 'family', 70),
  ('aunt-uncle-of', 'Aunt or uncle of', 'niece-nephew-of', 'family', 80),
  ('niece-nephew-of', 'Niece or nephew of', 'aunt-uncle-of', 'family', 90), ('cousin-of', 'Cousin of', 'cousin-of', 'family', 100),
  ('in-law-of', 'In-law of', 'in-law-of', 'family', 110), ('step-parent-of', 'Step-parent of', 'step-child-of', 'family', 120),
  ('step-child-of', 'Step-child of', 'step-parent-of', 'family', 130), ('friend-of', 'Friend of', 'friend-of', 'social', 140),
  ('neighbor-of', 'Neighbor of', 'neighbor-of', 'social', 150), ('coworker-of', 'Coworker of', 'coworker-of', 'professional', 160),
  ('provider-of', 'Service provider to', 'client-of', 'service', 170), ('client-of', 'Client of', 'provider-of', 'service', 180)
) t(key, label, inverse_key, category, sort_order);
