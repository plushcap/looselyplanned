-- Each person's record says which other people may work with their health, one by one. Someone chosen reads and changes
-- it, themselves and through their agent, as they do their own: so an Adult's agent, which reached only its own person's
-- health, reaches this person's too, and a Teen, who saw only their own, sees this person's. Nobody is chosen at first.
-- Each person chooses for themselves, and an adult who keeps a Teen's or a Kid's health and record for them too.
-- "Only me" stays the person's own, and what only adults see stays with the adults.
CREATE TABLE member_health_access (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  -- Whose health it is, and who may work with it.
  member_id uuid NOT NULL,
  given_to uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid DEFAULT current_member_id(),
  UNIQUE (household_id, id),
  UNIQUE (household_id, member_id, given_to),
  CHECK (member_id <> given_to),
  FOREIGN KEY (household_id, member_id) REFERENCES members (household_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, given_to) REFERENCES members (household_id, id) ON DELETE CASCADE
);
CREATE INDEX member_health_access_given_to ON member_health_access (given_to);

-- Whose choice it is. An agent never chooses, for anyone.
CREATE FUNCTION gives_health_access(person uuid) RETURNS boolean LANGUAGE sql STABLE
  RETURN is_person() AND can_change('health') AND (person = current_member_id()
    OR (is_adult() AND access_to('health') = 'all' AND access_to('family') = 'all'
      AND EXISTS (SELECT 1 FROM members m WHERE m.id = person AND m.role IN ('teen', 'kid') AND m.deleted_at IS NULL)));

ALTER TABLE member_health_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE member_health_access FORCE ROW LEVEL SECURITY;
CREATE POLICY system_jobs ON member_health_access USING (is_system() AND household_id = current_household_id())
  WITH CHECK (is_system() AND household_id = current_household_id());
CREATE POLICY read ON member_health_access FOR SELECT USING (in_household(household_id)
  AND (is_adult() OR member_id = current_member_id() OR given_to = current_member_id()));
-- Never to a Kid, whose role has no Health.
CREATE POLICY write_insert ON member_health_access FOR INSERT WITH CHECK (in_household(household_id)
  AND gives_health_access(member_id)
  AND EXISTS (SELECT 1 FROM members m WHERE m.id = given_to AND m.role <> 'kid' AND m.deleted_at IS NULL));
CREATE POLICY write_delete ON member_health_access FOR DELETE USING (in_household(household_id) AND gives_health_access(member_id));

-- As it was, and whose health besides their own this person was given.
CREATE OR REPLACE FUNCTION start_scope(scope text, household text, member text, agent_scopes text) RETURNS void
  LANGUAGE plpgsql AS $$
DECLARE
  r member_role;
  a record;
BEGIN
  PERFORM set_config('app.scope', scope, true), set_config('app.household_id', household, true),
    set_config('app.member_id', member, true), set_config('app.agent_scopes', agent_scopes, true);
  -- Under members' own policy, which these settings now answer. A person who is gone has no role, and no access.
  SELECT m.role INTO r FROM members m WHERE m.id = current_member_id() AND m.deleted_at IS NULL;
  PERFORM set_config('app.role', coalesce(r::text, ''), true);
  -- Every area is set, to none where the role has nothing, so nothing a connection held before can answer.
  FOR a IN SELECT x.area, max(x.level::text) FILTER (WHERE x.role = r) AS level FROM role_access x GROUP BY x.area LOOP
    PERFORM set_config('app_access.' || a.area, coalesce(a.level, 'none'), true);
  END LOOP;
  -- Set every time too, to nobody where there is no one.
  PERFORM set_config('app.health_people', coalesce((SELECT string_agg(g.member_id::text, ' ')
    FROM member_health_access g JOIN members m ON m.id = g.member_id
    WHERE r IS NOT NULL AND g.given_to = current_member_id() AND m.deleted_at IS NULL), ''), true);
END $$;

-- Whether this person gave the caller their health.
CREATE FUNCTION given_health(person uuid) RETURNS boolean LANGUAGE sql STABLE
  RETURN coalesce(person::text = ANY (string_to_array(current_setting('app.health_people', true), ' ')), false);

-- As they were, with the people who gave the caller their health. An agent sees no more of anyone than its person does.
CREATE OR REPLACE FUNCTION can_see_health(person uuid, vis item_visibility) RETURNS boolean LANGUAGE sql STABLE
  RETURN access_to('health') <> 'none' AND (is_person() OR person = current_member_id() OR given_health(person)) AND CASE vis
    WHEN 'only_me' THEN person = current_member_id()
    WHEN 'adults' THEN is_adult() AND access_to('health') IN ('all', 'view')
    WHEN 'person_and_adults' THEN person = current_member_id() OR given_health(person)
      OR (is_adult() AND access_to('health') IN ('all', 'view'))
    ELSE person = current_member_id() OR given_health(person) OR access_to('health') IN ('all', 'view') END;
CREATE OR REPLACE FUNCTION can_change_health(person uuid, vis item_visibility) RETURNS boolean LANGUAGE sql STABLE
  RETURN can_change('health') AND can_see_health(person, vis)
    AND (access_to('health') = 'all' OR person = current_member_id() OR given_health(person));
