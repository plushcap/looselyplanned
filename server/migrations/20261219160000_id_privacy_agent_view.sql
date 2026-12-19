-- "Only me" on an ID means the person it belongs to, whoever added it: an adult can no longer add a Teen's ID the Teen can't see.
CREATE OR REPLACE FUNCTION is_person() RETURNS boolean LANGUAGE sql STABLE
  RETURN coalesce(current_setting('app.agent_scopes', true), '') = '';

DROP POLICY identity_read ON identity_documents;
CREATE POLICY identity_read ON identity_documents FOR SELECT USING (in_household(household_id) AND (
  (visibility = 'only_me' AND member_id = current_member_id() AND access_to('family') <> 'none')
  OR (visibility <> 'only_me' AND (access_to('family') IN ('all', 'view') OR (access_to('family') = 'own' AND member_id = current_member_id() AND visibility <> 'adults')))));
DROP POLICY identity_write ON identity_documents;
CREATE POLICY identity_write ON identity_documents USING (in_household(household_id) AND can_change('family') AND (
  (visibility = 'only_me' AND member_id = current_member_id())
  OR (visibility <> 'only_me' AND (access_to('family') = 'all' OR (member_id = current_member_id() AND visibility <> 'adults')))));

-- What agents are asking for, and the household's own notices, are for the person, not their agent.
DROP POLICY notifications_own ON notifications;
CREATE POLICY notifications_own ON notifications USING (in_household(household_id) AND member_id = current_member_id()
  AND (is_person() OR (kind NOT IN ('approval', 'system') AND (area IS NULL OR access_to(area) <> 'none')))) WITH CHECK (in_household(household_id));
