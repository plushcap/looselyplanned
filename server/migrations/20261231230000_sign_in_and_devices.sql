-- Wrong tries are forgotten with time: `failed_attempts` counts up to this moment.
ALTER TABLE credentials ADD COLUMN counted_at timestamptz;
-- Whether this person ever had a password: kept when their role ends their sign-in, so a new invitation is still known to replace one.
ALTER TABLE credentials ADD COLUMN had_password boolean NOT NULL DEFAULT false;
UPDATE credentials SET had_password = true WHERE password_hash IS NOT NULL;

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
-- What is there is looked up: an insert that turns into an update is seen here as an insert first.
CREATE FUNCTION guard_profile_email() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_scope() = 'member' AND NEW.email IS DISTINCT FROM (SELECT email FROM member_profiles WHERE member_id = NEW.member_id)
     AND (NOT is_person() OR NOT (NEW.member_id = current_member_id()
       OR access_to('settings') = 'all' OR EXISTS (SELECT FROM members WHERE id = NEW.member_id AND role = 'kid'))) THEN
    RAISE EXCEPTION 'this email address is not theirs to change' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_profile_email BEFORE INSERT OR UPDATE ON member_profiles
  FOR EACH ROW EXECUTE FUNCTION guard_profile_email();
