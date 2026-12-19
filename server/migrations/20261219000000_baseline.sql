-- Loosely Planned baseline schema. PostgreSQL 19.
-- Every table has forced row-level security. A request's transaction sets
--   app.scope         'member' (a signed-in person or their agent), 'auth' (sign-in code) or 'system' (jobs)
--   app.household_id  the household
--   app.member_id     the person
-- and nothing is visible until it does.

CREATE FUNCTION current_scope() RETURNS text LANGUAGE sql STABLE
  RETURN coalesce(current_setting('app.scope', true), '');
CREATE FUNCTION current_household_id() RETURNS uuid LANGUAGE sql STABLE
  RETURN nullif(current_setting('app.household_id', true), '')::uuid;
CREATE FUNCTION current_member_id() RETURNS uuid LANGUAGE sql STABLE
  RETURN nullif(current_setting('app.member_id', true), '')::uuid;

CREATE TYPE member_role AS ENUM ('owner', 'adult', 'teen', 'kid');
CREATE TYPE access_level AS ENUM ('none', 'own', 'view', 'asks', 'all');
CREATE TYPE priority AS ENUM ('low', 'medium', 'high');
CREATE TYPE item_visibility AS ENUM ('everyone', 'adults', 'person_and_adults', 'only_me');

CREATE FUNCTION touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at := now(); RETURN NEW; END $$;

-- ── Household and people ─────────────────────────────────────────────────────────────

CREATE TABLE households (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  time_zone text NOT NULL DEFAULT 'America/New_York',
  settings jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- One household per installation.
CREATE UNIQUE INDEX households_only_one ON households ((true));

CREATE TABLE members (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  role member_role NOT NULL,
  tint smallint NOT NULL DEFAULT 0 CHECK (tint BETWEEN 0 AND 4),
  photo_key text,
  theme text NOT NULL DEFAULT 'system' CHECK (theme IN ('light', 'dark', 'system')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid,
  deleted_at timestamptz,
  UNIQUE (household_id, id)
);
CREATE UNIQUE INDEX members_one_owner ON members (household_id) WHERE role = 'owner' AND deleted_at IS NULL;

-- Apart from members, whose names and roles everyone sees: these show to the person and to whoever has Family.
CREATE TABLE member_profiles (
  member_id uuid PRIMARY KEY,
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  legal_name text, birth_date date, phone text, school_or_work text, allergies text, emergency_contact text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (household_id, member_id) REFERENCES members (household_id, id) ON DELETE CASCADE
);

CREATE TABLE role_access (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  role member_role NOT NULL,
  area text NOT NULL,
  level access_level NOT NULL,
  UNIQUE (household_id, role, area)
);

CREATE FUNCTION current_member_role() RETURNS member_role LANGUAGE sql STABLE
  RETURN (SELECT role FROM members WHERE id = current_member_id() AND deleted_at IS NULL);
-- For an agent, app.agent_scopes ('tasks:read trips:write …') narrows the person's own access
-- to what they granted that one client. Empty for a person.
CREATE FUNCTION access_to(area_name text) RETURNS access_level LANGUAGE sql STABLE
  RETURN (SELECT CASE
      WHEN scopes = '' OR area_name || ':write' = ANY (string_to_array(scopes, ' ')) THEN level
      WHEN area_name || ':read' = ANY (string_to_array(scopes, ' ')) THEN CASE level WHEN 'all' THEN 'view' ELSE level END
      ELSE 'none' END
    FROM (SELECT coalesce((SELECT level FROM role_access WHERE role = current_member_role() AND area = area_name), 'none') AS level,
                 coalesce(current_setting('app.agent_scopes', true), '') AS scopes) a);
-- 'own' reads the same whatever an agent was granted, so every write policy asks this as well.
CREATE FUNCTION can_change(area_name text) RETURNS boolean LANGUAGE sql STABLE
  RETURN access_to(area_name) IN ('all', 'own') AND (coalesce(current_setting('app.agent_scopes', true), '') = ''
    OR area_name || ':write' = ANY (string_to_array(current_setting('app.agent_scopes', true), ' ')));
CREATE FUNCTION is_adult() RETURNS boolean LANGUAGE sql STABLE
  RETURN coalesce(current_member_role() IN ('owner', 'adult'), false);
CREATE FUNCTION in_household(h uuid) RETURNS boolean LANGUAGE sql STABLE
  RETURN h = current_household_id() AND current_scope() IN ('member', 'system', 'auth');
CREATE FUNCTION is_system() RETURNS boolean LANGUAGE sql STABLE
  RETURN current_scope() = 'system';

-- ── Sign-in: readable only in the 'auth' scope ───────────────────────────────────────

CREATE TABLE credentials (
  member_id uuid PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE,
  username text CHECK (username = lower(username) AND length(username) BETWEEN 3 AND 64),
  password_hash text,
  pin_hash text,
  totp_secret_sealed text,
  totp_confirmed_at timestamptz,
  totp_last_step bigint,
  failed_attempts integer NOT NULL DEFAULT 0,
  locked_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (username)
);
CREATE TABLE recovery_codes (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  member_id uuid NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  code_hash text NOT NULL UNIQUE,
  used_at timestamptz
);
CREATE TABLE passkeys (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  member_id uuid NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  credential_id text NOT NULL UNIQUE,
  public_key bytea NOT NULL,
  counter bigint NOT NULL DEFAULT 0,
  transports text[] NOT NULL DEFAULT '{}',
  label text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz
);
CREATE INDEX passkeys_member ON passkeys (member_id);
CREATE TABLE auth_challenges (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  kind text NOT NULL,
  member_id uuid REFERENCES members(id) ON DELETE CASCADE,
  challenge text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE TABLE sessions (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  member_id uuid NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  user_agent text,
  method text NOT NULL CHECK (method IN ('password', 'passkey', 'pin', 'invite')),
  reauthenticated_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE INDEX sessions_member ON sessions (member_id);
-- Devices an adult approved for kids' PIN sign-in.
CREATE TABLE approved_devices (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL REFERENCES households(id),
  token_hash text NOT NULL UNIQUE,
  label text NOT NULL,
  approved_by uuid NOT NULL REFERENCES members(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
CREATE TABLE invitations (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  member_id uuid NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  created_by uuid REFERENCES members(id),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Roles, removal and moving household are settings, whoever may edit profiles.
CREATE FUNCTION guard_member_changes() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_scope() = 'member' AND (NEW.role, NEW.deleted_at, NEW.household_id) IS DISTINCT FROM (OLD.role, OLD.deleted_at, OLD.household_id)
     AND (access_to('settings') <> 'all' OR OLD.role = 'owner' OR NEW.role = 'owner') THEN
    RAISE EXCEPTION 'only the owner changes roles' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_member_changes BEFORE UPDATE ON members FOR EACH ROW EXECUTE FUNCTION guard_member_changes();

-- ── Agents, OAuth, activity, approvals ───────────────────────────────────────────────

CREATE TABLE agents (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  member_id uuid NOT NULL UNIQUE,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  FOREIGN KEY (household_id, member_id) REFERENCES members (household_id, id) ON DELETE CASCADE
);
CREATE TABLE oauth_clients (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  name text NOT NULL,
  redirect_uris text[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE mcp_clients (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  agent_id uuid NOT NULL,
  oauth_client_id uuid NOT NULL REFERENCES oauth_clients(id),
  client_name text NOT NULL,
  scopes text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at timestamptz,
  UNIQUE (household_id, id),
  FOREIGN KEY (household_id, agent_id) REFERENCES agents (household_id, id) ON DELETE CASCADE
);
CREATE TABLE oauth_codes (
  code_hash text PRIMARY KEY,
  mcp_client_id uuid NOT NULL REFERENCES mcp_clients(id) ON DELETE CASCADE,
  redirect_uri text NOT NULL,
  code_challenge text NOT NULL,
  resource text NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);
CREATE TABLE oauth_tokens (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  mcp_client_id uuid NOT NULL REFERENCES mcp_clients(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('access', 'refresh')),
  token_hash text NOT NULL UNIQUE,
  resource text NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX oauth_tokens_client ON oauth_tokens (mcp_client_id);

CREATE TABLE agent_activity (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  agent_id uuid NOT NULL, member_id uuid NOT NULL, client_id uuid,
  action text NOT NULL,
  summary text NOT NULL,
  target_type text, target_id uuid,
  outcome text NOT NULL CHECK (outcome IN ('done', 'refused', 'failed', 'pending', 'approved', 'declined', 'expired')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id)
);
CREATE INDEX agent_activity_recent ON agent_activity (household_id, created_at DESC);
CREATE TABLE approvals (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  agent_activity_id uuid NOT NULL REFERENCES agent_activity(id) ON DELETE CASCADE,
  for_member_id uuid NOT NULL,
  audience text NOT NULL CHECK (audience IN ('person', 'adults')),
  operation text NOT NULL,
  input jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'declined', 'expired', 'failed')),
  decided_by uuid, decided_at timestamptz,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX approvals_pending ON approvals (household_id, expires_at) WHERE status = 'pending';

CREATE TABLE audit_log (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid REFERENCES households(id),
  member_id uuid, agent_id uuid,
  event text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_recent ON audit_log (created_at DESC);

-- ── Tasks and the five things they link to ───────────────────────────────────────────

CREATE TABLE task_categories (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
  icon text NOT NULL DEFAULT 'tag',
  rank text COLLATE "C" NOT NULL,
  default_priority priority NOT NULL DEFAULT 'medium',
  visibility text NOT NULL DEFAULT 'everyone' CHECK (visibility IN ('everyone', 'owner')),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid DEFAULT current_member_id(), deleted_at timestamptz,
  UNIQUE (household_id, id)
);
CREATE UNIQUE INDEX task_categories_name ON task_categories (household_id, lower(name)) WHERE deleted_at IS NULL;

CREATE TABLE tasks (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  notes text NOT NULL DEFAULT '',
  category_id uuid NOT NULL,
  priority priority NOT NULL DEFAULT 'medium',
  due_on date,
  assignee_id uuid,
  rank text COLLATE "C" NOT NULL,
  repeat_rule jsonb, repeat_anchor text NOT NULL DEFAULT 'due' CHECK (repeat_anchor IN ('due', 'done')),
  repeat_until date, repeat_left integer CHECK (repeat_left >= 0),
  series_id uuid, previous_id uuid UNIQUE,
  source_key text,
  -- Only its maker and its assignee see it, whatever its category: a private contact's yearly task.
  private boolean NOT NULL DEFAULT false,
  completed_at timestamptz, completed_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid DEFAULT current_member_id(), deleted_at timestamptz,
  UNIQUE (household_id, id),
  UNIQUE (household_id, source_key),
  FOREIGN KEY (household_id, category_id) REFERENCES task_categories (household_id, id),
  FOREIGN KEY (household_id, assignee_id) REFERENCES members (household_id, id)
);
CREATE INDEX tasks_open ON tasks (household_id, rank) WHERE completed_at IS NULL AND deleted_at IS NULL;
CREATE INDEX tasks_due ON tasks (household_id, due_on) WHERE deleted_at IS NULL;

CREATE TABLE projects (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  category_id uuid, started_on date NOT NULL, target_date date,
  notes text NOT NULL DEFAULT '',
  budget_planned_cents bigint CHECK (budget_planned_cents >= 0),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'done')),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid DEFAULT current_member_id(), deleted_at timestamptz,
  UNIQUE (household_id, id),
  FOREIGN KEY (household_id, category_id) REFERENCES task_categories (household_id, id)
);
CREATE TABLE trips (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  destination text NOT NULL DEFAULT '',
  start_date date, end_date date,
  budget_cents bigint CHECK (budget_cents >= 0),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid DEFAULT current_member_id(), deleted_at timestamptz,
  UNIQUE (household_id, id),
  CHECK (end_date IS NULL OR (start_date IS NOT NULL AND end_date >= start_date))
);
CREATE TABLE budget_lines (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  project_id uuid, trip_id uuid,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  amount_cents bigint NOT NULL CHECK (amount_cents >= 0),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid DEFAULT current_member_id(),
  CHECK (num_nonnulls(project_id, trip_id) = 1),
  FOREIGN KEY (household_id, project_id) REFERENCES projects (household_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, trip_id) REFERENCES trips (household_id, id) ON DELETE CASCADE
);
CREATE TABLE itinerary_items (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  trip_id uuid NOT NULL,
  day date NOT NULL, starts_at time,
  kind text NOT NULL CHECK (kind IN ('drive', 'stay', 'food', 'activity', 'ticket')),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 160),
  details text NOT NULL DEFAULT '', confirmation_code text,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid DEFAULT current_member_id(),
  FOREIGN KEY (household_id, trip_id) REFERENCES trips (household_id, id) ON DELETE CASCADE
);
CREATE INDEX itinerary_items_trip ON itinerary_items (trip_id, day, starts_at);
CREATE TABLE packing_items (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  trip_id uuid NOT NULL, member_id uuid,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  packed boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (household_id, trip_id) REFERENCES trips (household_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, member_id) REFERENCES members (household_id, id)
);
CREATE TABLE contacts (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  category text NOT NULL DEFAULT '', detail text NOT NULL DEFAULT '',
  phones text[] NOT NULL DEFAULT '{}', emails text[] NOT NULL DEFAULT '{}',
  address text NOT NULL DEFAULT '', notes text NOT NULL DEFAULT '',
  visibility text NOT NULL DEFAULT 'everyone' CHECK (visibility IN ('everyone', 'only_me')),
  owner_id uuid NOT NULL DEFAULT current_member_id(),
  photo_key text,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid DEFAULT current_member_id(), deleted_at timestamptz,
  UNIQUE (household_id, id),
  FOREIGN KEY (household_id, owner_id) REFERENCES members (household_id, id)
);
CREATE TABLE contact_dates (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  contact_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('birthday', 'anniversary', 'custom')),
  month smallint NOT NULL CHECK (month BETWEEN 1 AND 12),
  day smallint NOT NULL CHECK (day BETWEEN 1 AND 31),
  year smallint CHECK (year BETWEEN 1850 AND 2200),
  label text NOT NULL DEFAULT '', partner_name text NOT NULL DEFAULT '',
  day_of_nudge boolean NOT NULL DEFAULT false,
  remind_days_before smallint CHECK (remind_days_before BETWEEN 0 AND 365),
  remind_member_ids uuid[] NOT NULL DEFAULT '{}',
  task_title text, task_lead_days smallint CHECK (task_lead_days BETWEEN 0 AND 365), task_assignee_id uuid,
  draft_message text, draft_year smallint, draft_by text,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  CHECK (make_date(2000, month, day) IS NOT NULL),
  FOREIGN KEY (household_id, contact_id) REFERENCES contacts (household_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, task_assignee_id) REFERENCES members (household_id, id)
);
CREATE TABLE date_wishes (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  contact_date_id uuid NOT NULL, year smallint NOT NULL,
  wished_at timestamptz NOT NULL DEFAULT now(),
  how text NOT NULL CHECK (how IN ('text', 'call', 'other')),
  member_id uuid NOT NULL DEFAULT current_member_id(),
  UNIQUE (contact_date_id, year),
  FOREIGN KEY (household_id, contact_date_id) REFERENCES contact_dates (household_id, id) ON DELETE CASCADE
);
CREATE TABLE purchases (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  item text NOT NULL CHECK (length(item) BETWEEN 1 AND 160),
  type text NOT NULL DEFAULT 'Other', store text NOT NULL DEFAULT '', location text NOT NULL DEFAULT '',
  purchased_on date NOT NULL, price_cents bigint CHECK (price_cents >= 0),
  order_no text NOT NULL DEFAULT '', model text NOT NULL DEFAULT '', serial text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid DEFAULT current_member_id(), deleted_at timestamptz,
  UNIQUE (household_id, id)
);
CREATE TABLE warranties (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  purchase_id uuid NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  length_months integer CHECK (length_months > 0), covered_until date NOT NULL,
  provider text NOT NULL DEFAULT '', plan_no text NOT NULL DEFAULT '', claim_contact_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (household_id, purchase_id) REFERENCES purchases (household_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, claim_contact_id) REFERENCES contacts (household_id, id) ON DELETE SET NULL (claim_contact_id)
);
CREATE INDEX warranties_purchase ON warranties (purchase_id);

-- Links. Real foreign keys: deleting either side removes the link, never the other side.
DO $$
DECLARE l record;
BEGIN
  FOR l IN SELECT * FROM (VALUES
    ('task_projects','task_id','tasks','project_id','projects'), ('task_trips','task_id','tasks','trip_id','trips'),
    ('task_contacts','task_id','tasks','contact_id','contacts'), ('task_people','task_id','tasks','member_id','members'),
    ('task_purchases','task_id','tasks','purchase_id','purchases'),
    ('project_members','project_id','projects','member_id','members'), ('trip_members','trip_id','trips','member_id','members'),
    ('project_contacts','project_id','projects','contact_id','contacts'), ('project_trips','project_id','projects','trip_id','trips'),
    ('project_purchases','project_id','projects','purchase_id','purchases'), ('trip_contacts','trip_id','trips','contact_id','contacts')
  ) v(t, a, ta, b, tb) LOOP
    EXECUTE format('CREATE TABLE %1$I (
      id uuid NOT NULL DEFAULT uuidv7() UNIQUE,
      household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
      %2$I uuid NOT NULL, %4$I uuid NOT NULL, PRIMARY KEY (%2$I, %4$I),
      FOREIGN KEY (household_id, %2$I) REFERENCES %3$I (household_id, id) ON DELETE CASCADE,
      FOREIGN KEY (household_id, %4$I) REFERENCES %5$I (household_id, id) ON DELETE CASCADE)', l.t, l.a, l.ta, l.b, l.tb);
    EXECUTE format('CREATE INDEX ON %I (%I)', l.t, l.b);
  END LOOP;
END $$;

-- ── Documents and IDs ────────────────────────────────────────────────────────────────

CREATE TABLE folders (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  parent_id uuid, name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  root text CHECK (root IN ('projects', 'purchases', 'trips', 'contacts', 'family')),
  project_id uuid UNIQUE, trip_id uuid UNIQUE, contact_id uuid UNIQUE, purchase_id uuid UNIQUE, member_id uuid UNIQUE,
  -- What is left of a private contact's folder: still its owner's alone.
  private_to uuid,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid DEFAULT current_member_id(), deleted_at timestamptz,
  UNIQUE (household_id, id), UNIQUE (household_id, root),
  CHECK (num_nonnulls(root, project_id, trip_id, contact_id, purchase_id, member_id) <= 1),
  FOREIGN KEY (household_id, parent_id) REFERENCES folders (household_id, id) ON DELETE SET NULL (parent_id),
  FOREIGN KEY (household_id, project_id) REFERENCES projects (household_id, id) ON DELETE SET NULL (project_id),
  FOREIGN KEY (household_id, trip_id) REFERENCES trips (household_id, id) ON DELETE SET NULL (trip_id),
  FOREIGN KEY (household_id, contact_id) REFERENCES contacts (household_id, id) ON DELETE SET NULL (contact_id),
  FOREIGN KEY (household_id, purchase_id) REFERENCES purchases (household_id, id) ON DELETE SET NULL (purchase_id),
  FOREIGN KEY (household_id, member_id) REFERENCES members (household_id, id),
  FOREIGN KEY (household_id, private_to) REFERENCES members (household_id, id)
);
CREATE TABLE identity_documents (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  member_id uuid NOT NULL,
  type text NOT NULL CHECK (type IN ('passport', 'global_entry', 'drivers_license', 'social_security', 'state_id', 'other')),
  number_sealed text, number_last4 text CHECK (length(number_last4) <= 4),
  -- Everything else printed on the ID (names, birth place, country): sealed as one JSON text.
  fields_sealed text,
  issued_on date, expires_on date,
  remind_months_before smallint CHECK (remind_months_before BETWEEN 0 AND 24),
  renewal_task_id uuid,
  visibility item_visibility NOT NULL DEFAULT 'person_and_adults',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid DEFAULT current_member_id(), deleted_at timestamptz,
  UNIQUE (household_id, id),
  -- Agents may learn that a Social Security record exists, and nothing else about it.
  CHECK (type <> 'social_security' OR expires_on IS NULL),
  FOREIGN KEY (household_id, member_id) REFERENCES members (household_id, id),
  FOREIGN KEY (household_id, renewal_task_id) REFERENCES tasks (household_id, id) ON DELETE SET NULL (renewal_task_id)
);
CREATE TABLE documents (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  folder_id uuid, identity_document_id uuid,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  kind text NOT NULL DEFAULT 'other' CHECK (kind IN ('receipt', 'warranty', 'manual', 'id', 'photo', 'other')),
  mime text NOT NULL, size_bytes bigint NOT NULL CHECK (size_bytes >= 0),
  storage_key text NOT NULL UNIQUE, key_sealed text NOT NULL,
  expires_on date, visibility item_visibility NOT NULL DEFAULT 'everyone',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid DEFAULT current_member_id(), deleted_at timestamptz,
  UNIQUE (household_id, id),
  CHECK ((kind = 'id') = (identity_document_id IS NOT NULL)),
  FOREIGN KEY (household_id, folder_id) REFERENCES folders (household_id, id) ON DELETE SET NULL (folder_id),
  FOREIGN KEY (household_id, identity_document_id) REFERENCES identity_documents (household_id, id) ON DELETE CASCADE
);
CREATE INDEX documents_folder ON documents (folder_id) WHERE deleted_at IS NULL;

-- ── Notifications and operations ─────────────────────────────────────────────────────

CREATE TABLE notifications (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  member_id uuid NOT NULL, kind text NOT NULL,
  area text, -- what it tells about, so an agent sees only notices from its own areas
  title text NOT NULL, body text NOT NULL DEFAULT '', link text NOT NULL DEFAULT '/',
  source_key text, read_at timestamptz, pushed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (member_id, source_key),
  FOREIGN KEY (household_id, member_id) REFERENCES members (household_id, id) ON DELETE CASCADE
);
CREATE TABLE push_subscriptions (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  member_id uuid NOT NULL DEFAULT current_member_id(),
  endpoint_hash text NOT NULL UNIQUE, subscription_sealed text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (household_id, member_id) REFERENCES members (household_id, id) ON DELETE CASCADE
);
CREATE TABLE system_settings (key text PRIMARY KEY, value jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE backup_recipients (
  id uuid PRIMARY KEY DEFAULT uuidv7(), recipient text NOT NULL UNIQUE, label text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid
);
CREATE TABLE backup_runs (
  id uuid PRIMARY KEY DEFAULT uuidv7(), file_name text, trigger text NOT NULL CHECK (trigger IN ('schedule', 'manual')),
  status text NOT NULL CHECK (status IN ('running', 'done', 'failed')), size_bytes bigint, sha256 text, error text,
  row_counts jsonb, off_server_at timestamptz, off_server_error text,
  verified_at timestamptz, verify_error text,
  started_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz
);
-- The Microsoft account backups are copied to. One per installation; its tokens are sealed.
CREATE TABLE onedrive_connection (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  connected_by uuid NOT NULL REFERENCES members(id),
  access_token_sealed text NOT NULL, refresh_token_sealed text NOT NULL,
  token_expires_at timestamptz NOT NULL,
  account_email text, auto_sync boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX onedrive_connection_only_one ON onedrive_connection ((true));

-- ── Row-level security ───────────────────────────────────────────────────────────────

-- Only sign-in code (scope 'auth') reads credentials; the app's actions can't, whatever they run.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['credentials','recovery_codes','passkeys','auth_challenges','sessions','approved_devices','invitations',
                           'oauth_clients','oauth_codes','oauth_tokens'] LOOP
    EXECUTE format('CREATE POLICY auth_only ON %I USING (current_scope() = ''auth'') WITH CHECK (current_scope() = ''auth'')', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['backup_recipients','backup_runs','system_settings','onedrive_connection'] LOOP
    EXECUTE format('CREATE POLICY system_only ON %I USING (is_system()) WITH CHECK (is_system())', t);
  END LOOP;
  -- Scheduled jobs act for the whole household.
  FOREACH t IN ARRAY ARRAY['members','member_profiles','role_access','agents','mcp_clients','agent_activity','approvals','task_categories','tasks','projects','trips',
    'budget_lines','itinerary_items','packing_items','contacts','contact_dates','date_wishes','purchases','warranties','task_projects','task_trips',
    'task_contacts','task_people','task_purchases','project_members','trip_members','project_contacts','project_trips','project_purchases',
    'trip_contacts','folders','identity_documents','documents','notifications','push_subscriptions'] LOOP
    EXECUTE format('CREATE POLICY system_jobs ON %I USING (is_system() AND household_id = current_household_id()) WITH CHECK (is_system() AND household_id = current_household_id())', t);
  END LOOP;
END $$;

-- A policy with no FOR clause also decides reads, and policies add up: a write policy must never see more than the read one.
CREATE POLICY households_read ON households FOR SELECT USING (current_scope() IN ('auth', 'system') OR id = current_household_id());
CREATE POLICY households_write ON households USING (current_scope() IN ('auth', 'system') OR (id = current_household_id() AND access_to('settings') = 'all'));
CREATE POLICY members_read ON members FOR SELECT USING (current_scope() = 'auth' OR in_household(household_id));
CREATE POLICY members_auth ON members USING (current_scope() = 'auth') WITH CHECK (current_scope() = 'auth');
CREATE POLICY members_insert ON members FOR INSERT WITH CHECK (in_household(household_id) AND role <> 'owner' AND access_to('settings') = 'all');
CREATE POLICY members_update ON members FOR UPDATE USING (in_household(household_id) AND (id = current_member_id() OR access_to('family') = 'all'));
CREATE POLICY profiles_read ON member_profiles FOR SELECT USING (in_household(household_id) AND (access_to('family') IN ('all', 'view')
  OR (member_id = current_member_id() AND (access_to('family') = 'own' OR coalesce(current_setting('app.agent_scopes', true), '') = ''))));
CREATE POLICY profiles_write ON member_profiles USING (in_household(household_id) AND (access_to('family') = 'all' OR (can_change('family') AND member_id = current_member_id())));
CREATE POLICY role_access_read ON role_access FOR SELECT USING (current_scope() = 'auth' OR in_household(household_id));
CREATE POLICY role_access_auth ON role_access FOR INSERT WITH CHECK (current_scope() = 'auth');
CREATE POLICY role_access_write ON role_access FOR UPDATE USING (in_household(household_id) AND access_to('settings') = 'all');

CREATE POLICY agents_read ON agents FOR SELECT USING (current_scope() = 'auth' OR in_household(household_id));
CREATE POLICY agents_auth ON agents USING (current_scope() = 'auth') WITH CHECK (current_scope() = 'auth');
CREATE POLICY agents_write ON agents USING (in_household(household_id) AND (member_id = current_member_id() OR access_to('settings') = 'all'));
CREATE POLICY mcp_clients_auth ON mcp_clients USING (current_scope() = 'auth') WITH CHECK (current_scope() = 'auth');
CREATE POLICY mcp_clients_rw ON mcp_clients USING (in_household(household_id) AND (access_to('settings') = 'all'
  OR EXISTS (SELECT 1 FROM agents a WHERE a.id = agent_id AND a.member_id = current_member_id())));
CREATE POLICY activity_read ON agent_activity FOR SELECT USING (in_household(household_id) AND (member_id = current_member_id() OR access_to('settings') = 'all'));
CREATE POLICY activity_add ON agent_activity FOR INSERT WITH CHECK (in_household(household_id) AND member_id = current_member_id());
CREATE POLICY activity_decide ON agent_activity FOR UPDATE USING (in_household(household_id) AND (member_id = current_member_id() OR is_adult()));
CREATE POLICY approvals_rw ON approvals USING (in_household(household_id) AND (for_member_id = current_member_id() OR (audience = 'adults' AND is_adult())))
  WITH CHECK (in_household(household_id));
-- Anyone may add to the audit log; only someone with Settings may read it, and nobody may change it.
CREATE POLICY audit_add ON audit_log FOR INSERT WITH CHECK (current_scope() <> '');
CREATE POLICY audit_read ON audit_log FOR SELECT USING (is_system() OR (household_id = current_household_id() AND access_to('settings') = 'all'));
CREATE POLICY audit_retention ON audit_log FOR DELETE USING (is_system());

CREATE POLICY categories_read ON task_categories FOR SELECT USING (in_household(household_id));
CREATE POLICY categories_auth ON task_categories FOR INSERT WITH CHECK (current_scope() = 'auth');
CREATE POLICY categories_write ON task_categories USING (in_household(household_id) AND current_member_role() <> 'kid' AND can_change('tasks'));

-- A category only its owner sees hides its tasks from everyone but their creator and assignee.
CREATE FUNCTION can_see_task(creator uuid, assignee uuid, category uuid, private boolean) RETURNS boolean LANGUAGE sql STABLE
  RETURN creator = current_member_id() OR assignee = current_member_id()
    OR (NOT private AND access_to('tasks') IN ('all', 'view') AND EXISTS (SELECT 1 FROM task_categories c WHERE c.id = category AND c.visibility = 'everyone'));
CREATE POLICY tasks_read ON tasks FOR SELECT USING (in_household(household_id) AND access_to('tasks') <> 'none' AND can_see_task(created_by, assignee_id, category_id, private));
CREATE POLICY tasks_add ON tasks FOR INSERT WITH CHECK (in_household(household_id) AND (created_by = current_member_id() OR previous_id IS NOT NULL)
  AND can_change('tasks') AND (access_to('tasks') = 'all' OR assignee_id = current_member_id()));
CREATE POLICY tasks_change ON tasks FOR UPDATE USING (in_household(household_id) AND can_change('tasks') AND can_see_task(created_by, assignee_id, category_id, private));

DO $$
DECLARE r record;
BEGIN
  -- Whole areas: read at 'view' or above, write at 'all'.
  FOR r IN SELECT * FROM (VALUES ('projects','projects'),('trips','trips'),('purchases','purchases')) v(t, area) LOOP
    EXECUTE format('CREATE POLICY area_read ON %I FOR SELECT USING (in_household(household_id) AND access_to(%L) IN (''all'',''view''))', r.t, r.area);
    EXECUTE format('CREATE POLICY area_write ON %I USING (in_household(household_id) AND access_to(%L) = ''all'')', r.t, r.area);
  END LOOP;
  -- Parts of an item follow the item: its own policies decide inside the EXISTS.
  FOR r IN SELECT * FROM (VALUES ('itinerary_items','trips','trip_id','trips'),('packing_items','trips','trip_id','trips'),('warranties','purchases','purchase_id','purchases')) v(t, p, k, area) LOOP
    EXECUTE format('CREATE POLICY part_read ON %I FOR SELECT USING (in_household(household_id) AND EXISTS (SELECT 1 FROM %I p WHERE p.id = %I))', r.t, r.p, r.k);
    EXECUTE format('CREATE POLICY part_write ON %I USING (in_household(household_id) AND access_to(%L) = ''all'' AND EXISTS (SELECT 1 FROM %I p WHERE p.id = %I))', r.t, r.area, r.p, r.k);
  END LOOP;
  -- Links show only when both ends do.
  FOR r IN SELECT * FROM (VALUES
    ('task_projects','task_id','tasks','project_id','projects'), ('task_trips','task_id','tasks','trip_id','trips'),
    ('task_contacts','task_id','tasks','contact_id','contacts'), ('task_people','task_id','tasks','member_id','members'),
    ('task_purchases','task_id','tasks','purchase_id','purchases'),
    ('project_members','project_id','projects','member_id','members'), ('trip_members','trip_id','trips','member_id','members'),
    ('project_contacts','project_id','projects','contact_id','contacts'), ('project_trips','project_id','projects','trip_id','trips'),
    ('project_purchases','project_id','projects','purchase_id','purchases'), ('trip_contacts','trip_id','trips','contact_id','contacts')
  ) v(t, a, ta, b, tb) LOOP
    EXECUTE format('CREATE POLICY link_read ON %1$I FOR SELECT USING (in_household(household_id) AND EXISTS (SELECT 1 FROM %3$I x WHERE x.id = %2$I) AND EXISTS (SELECT 1 FROM %5$I y WHERE y.id = %4$I))', r.t, r.a, r.ta, r.b, r.tb);
    EXECUTE format('CREATE POLICY link_write ON %1$I USING (in_household(household_id) AND can_change(%6$L) AND EXISTS (SELECT 1 FROM %3$I x WHERE x.id = %2$I) AND EXISTS (SELECT 1 FROM %5$I y WHERE y.id = %4$I))', r.t, r.a, r.ta, r.b, r.tb, r.ta);
  END LOOP;
END $$;
CREATE POLICY budget_read ON budget_lines FOR SELECT USING (in_household(household_id)
  AND (EXISTS (SELECT 1 FROM projects p WHERE p.id = project_id) OR EXISTS (SELECT 1 FROM trips t WHERE t.id = trip_id)));
CREATE POLICY budget_write ON budget_lines USING (in_household(household_id)
  AND ((project_id IS NOT NULL AND access_to('projects') = 'all') OR (trip_id IS NOT NULL AND access_to('trips') = 'all')));

CREATE POLICY contacts_read ON contacts FOR SELECT USING (in_household(household_id) AND (
  (visibility = 'everyone' AND access_to('shared_contacts') IN ('all', 'view')) OR (visibility = 'only_me' AND owner_id = current_member_id() AND access_to('private_contacts') = 'own')));
CREATE POLICY contacts_write ON contacts USING (in_household(household_id) AND (
  (visibility = 'everyone' AND access_to('shared_contacts') = 'all') OR (visibility = 'only_me' AND owner_id = current_member_id() AND can_change('private_contacts'))));
CREATE FUNCTION can_change_contact(contact uuid) RETURNS boolean LANGUAGE sql STABLE
  RETURN EXISTS (SELECT 1 FROM contacts c WHERE c.id = contact AND CASE c.visibility WHEN 'everyone' THEN access_to('shared_contacts') = 'all' ELSE can_change('private_contacts') END);
CREATE POLICY dates_read ON contact_dates FOR SELECT USING (in_household(household_id) AND EXISTS (SELECT 1 FROM contacts c WHERE c.id = contact_id));
CREATE POLICY dates_write ON contact_dates USING (in_household(household_id) AND can_change_contact(contact_id));
CREATE POLICY wishes_read ON date_wishes FOR SELECT USING (in_household(household_id) AND EXISTS (SELECT 1 FROM contact_dates d WHERE d.id = contact_date_id));
CREATE POLICY wishes_write ON date_wishes USING (in_household(household_id) AND EXISTS (SELECT 1 FROM contact_dates d WHERE d.id = contact_date_id AND can_change_contact(d.contact_id)));

CREATE POLICY identity_read ON identity_documents FOR SELECT USING (in_household(household_id) AND (
  (visibility = 'only_me' AND created_by = current_member_id() AND access_to('family') <> 'none')
  OR (visibility <> 'only_me' AND (access_to('family') IN ('all', 'view') OR (access_to('family') = 'own' AND member_id = current_member_id() AND visibility <> 'adults')))));
CREATE POLICY identity_write ON identity_documents USING (in_household(household_id) AND can_change('family') AND (
  (visibility = 'only_me' AND created_by = current_member_id())
  OR (visibility <> 'only_me' AND (access_to('family') = 'all' OR (member_id = current_member_id() AND visibility <> 'adults')))));
-- A folder for an item shows when the item does, a folder inside another when that one does, and any
-- other to everyone with Documents. In PL/pgSQL, so that asking about its parent may ask this again.
CREATE FUNCTION can_see_folder(parent uuid, project uuid, trip uuid, contact uuid, purchase uuid, person uuid, only_for uuid) RETURNS boolean LANGUAGE plpgsql STABLE AS $$
BEGIN
  RETURN access_to('documents') <> 'none' AND (only_for IS NULL OR only_for = current_member_id())
    AND (parent IS NULL OR EXISTS (SELECT 1 FROM folders x WHERE x.id = parent))
    AND (num_nonnulls(project, trip, contact, purchase, person) = 0
      OR EXISTS (SELECT 1 FROM projects x WHERE x.id = project) OR EXISTS (SELECT 1 FROM trips x WHERE x.id = trip)
      OR EXISTS (SELECT 1 FROM contacts x WHERE x.id = contact) OR EXISTS (SELECT 1 FROM purchases x WHERE x.id = purchase)
      OR (person IS NOT NULL AND (access_to('documents') IN ('all', 'view') OR person = current_member_id())));
END $$;
CREATE POLICY folders_read ON folders FOR SELECT USING (in_household(household_id) AND can_see_folder(parent_id, project_id, trip_id, contact_id, purchase_id, member_id, private_to));
CREATE POLICY folders_write ON folders USING (in_household(household_id) AND can_change('documents') AND (access_to('documents') = 'all' OR created_by = current_member_id())
  AND can_see_folder(parent_id, project_id, trip_id, contact_id, purchase_id, member_id, private_to));
CREATE FUNCTION can_see_document(creator uuid, folder uuid, identity uuid, vis item_visibility) RETURNS boolean LANGUAGE sql STABLE
  RETURN CASE
    WHEN identity IS NOT NULL THEN EXISTS (SELECT 1 FROM identity_documents i WHERE i.id = identity)
    WHEN vis = 'only_me' THEN creator = current_member_id()
    WHEN vis = 'adults' AND NOT is_adult() THEN false
    WHEN access_to('documents') IN ('all', 'view') THEN folder IS NULL OR EXISTS (SELECT 1 FROM folders f WHERE f.id = folder)
    ELSE creator = current_member_id() OR EXISTS (SELECT 1 FROM folders f WHERE f.id = folder AND f.member_id = current_member_id()) END;
CREATE POLICY documents_read ON documents FOR SELECT USING (in_household(household_id) AND access_to('documents') <> 'none' AND can_see_document(created_by, folder_id, identity_document_id, visibility));
-- A scan belongs to its ID: Family decides who may change it.
CREATE POLICY documents_write ON documents USING (in_household(household_id) AND access_to('documents') <> 'none'
  AND CASE WHEN identity_document_id IS NULL THEN can_change('documents') ELSE can_change('family') END AND can_see_document(created_by, folder_id, identity_document_id, visibility));

CREATE POLICY notifications_own ON notifications USING (in_household(household_id) AND member_id = current_member_id()
  AND (area IS NULL OR coalesce(current_setting('app.agent_scopes', true), '') = '' OR access_to(area) <> 'none')) WITH CHECK (in_household(household_id));
CREATE POLICY push_own ON push_subscriptions USING (in_household(household_id) AND member_id = current_member_id());

DO $$
DECLARE t record;
BEGIN
  FOR t IN SELECT c.relname FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND c.relname <> 'schema_migrations' LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t.relname);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t.relname);
    IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = format('public.%I', t.relname)::regclass AND attname = 'updated_at') THEN
      EXECUTE format('CREATE TRIGGER touch BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION touch_updated_at()', t.relname);
    END IF;
  END LOOP;
END $$;
