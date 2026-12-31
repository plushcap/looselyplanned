-- Wrong tries are forgotten with time: `failed_attempts` counts up to this moment.
ALTER TABLE credentials ADD COLUMN counted_at timestamptz;
-- Wrong codes sent with the right password. They stay in `failed_attempts` until their person signs in.
ALTER TABLE credentials ADD COLUMN wrong_codes integer NOT NULL DEFAULT 0;
-- Whether this person ever had a password: kept when their role ends their sign-in, so a new invitation is still known to replace one.
ALTER TABLE credentials ADD COLUMN had_password boolean NOT NULL DEFAULT false;
UPDATE credentials SET had_password = true WHERE password_hash IS NOT NULL;
-- Whose sign-in a change of role ended before this version has no row here, or a PIN's. The log says how they signed in.
INSERT INTO credentials (member_id, had_password)
  SELECT m.id, true FROM members m WHERE m.deleted_at IS NULL AND EXISTS (SELECT FROM audit_log l
    WHERE l.member_id = m.id AND l.event = 'sign_in' AND l.detail ->> 'method' IN ('password', 'invite'))
  ON CONFLICT (member_id) DO UPDATE SET had_password = true;

-- A kid's session is known by the device it was opened on, and ends with it. The ones open now don't say: kids enter their PIN again.
ALTER TABLE sessions ADD COLUMN device_id uuid REFERENCES approved_devices(id) ON DELETE CASCADE;
CREATE INDEX sessions_device ON sessions (device_id) WHERE device_id IS NOT NULL;
UPDATE sessions SET revoked_at = now() WHERE method = 'pin' AND revoked_at IS NULL;
-- A device counts only while whoever approved it is still an adult here.
UPDATE approved_devices d SET revoked_at = now() FROM members m
  WHERE m.id = d.approved_by AND d.revoked_at IS NULL AND (m.deleted_at IS NOT NULL OR m.role NOT IN ('owner', 'adult'));

-- A device gets a person's notices only while it is signed in as them. The ones here don't say which sign-in they came with:
-- the app turns them on again by itself the next time it opens on a device that had them.
DELETE FROM push_subscriptions;
ALTER TABLE push_subscriptions ADD COLUMN session_id uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE;
CREATE INDEX push_subscriptions_session ON push_subscriptions (session_id);
CREATE POLICY push_auth ON push_subscriptions USING (current_scope() = 'auth');

-- Invitations are sent to it: only the person changes it, or whoever makes invitations, and an adult for a Kid. Never an agent.
-- An insert that turns into an update is seen here as an insert first, so there what is stored is looked up, and an address left
-- out changes nothing.
CREATE FUNCTION guard_profile_email() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE whose uuid := CASE TG_OP WHEN 'DELETE' THEN OLD.member_id ELSE NEW.member_id END;
BEGIN
  IF current_scope() = 'member' AND (CASE TG_OP
       WHEN 'UPDATE' THEN NEW.email IS DISTINCT FROM OLD.email OR NEW.member_id IS DISTINCT FROM OLD.member_id
       WHEN 'DELETE' THEN OLD.email IS NOT NULL
       ELSE NEW.email IS NOT NULL
         AND NEW.email IS DISTINCT FROM (SELECT email FROM member_profiles WHERE member_id = NEW.member_id) END)
     AND (NOT is_person() OR (TG_OP = 'UPDATE' AND NEW.member_id IS DISTINCT FROM OLD.member_id)
       OR NOT (whose = current_member_id() OR access_to('settings') = 'all'
         OR (EXISTS (SELECT FROM members WHERE id = whose AND role = 'kid')
           AND EXISTS (SELECT FROM members WHERE id = current_member_id() AND role IN ('owner', 'adult'))))) THEN
    RAISE EXCEPTION 'this email address is not theirs to change' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_profile_email BEFORE INSERT OR UPDATE OR DELETE ON member_profiles
  FOR EACH ROW EXECUTE FUNCTION guard_profile_email();
