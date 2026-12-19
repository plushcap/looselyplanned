-- Write policies that matched the code's own checks only loosely. The code gives the clear refusal;
-- these make the database refuse the same things.

-- A person, not an agent acting for them.
CREATE OR REPLACE FUNCTION is_person() RETURNS boolean LANGUAGE sql STABLE
  RETURN coalesce(current_setting('app.agent_scopes', true), '') = '';

-- A person changes their own name, colour and theme. Their agent does only with family:write.
DROP POLICY members_update ON members;
CREATE POLICY members_update ON members FOR UPDATE USING (in_household(household_id) AND (is_person() OR can_change('family'))
  AND (id = current_member_id() OR access_to('family') = 'all'));

-- Agents and their connections are set up by people only.
DROP POLICY agents_write ON agents;
CREATE POLICY agents_write ON agents USING (in_household(household_id) AND is_person() AND (member_id = current_member_id() OR access_to('settings') = 'all'));
DROP POLICY mcp_clients_rw ON mcp_clients;
CREATE POLICY mcp_clients_read ON mcp_clients FOR SELECT USING (in_household(household_id) AND (access_to('settings') = 'all'
  OR EXISTS (SELECT 1 FROM agents a WHERE a.id = agent_id AND a.member_id = current_member_id())));
CREATE POLICY mcp_clients_change ON mcp_clients FOR UPDATE USING (in_household(household_id) AND is_person() AND (access_to('settings') = 'all'
  OR EXISTS (SELECT 1 FROM agents a WHERE a.id = agent_id AND a.member_id = current_member_id())));

-- An agent asks; only a person decides, and only the one the request was put to.
DROP POLICY activity_decide ON agent_activity;
CREATE POLICY activity_decide ON agent_activity FOR UPDATE USING (in_household(household_id) AND is_person() AND (member_id = current_member_id() OR is_adult()));
DROP POLICY approvals_rw ON approvals;
CREATE POLICY approvals_read ON approvals FOR SELECT USING (in_household(household_id) AND (for_member_id = current_member_id() OR (audience = 'adults' AND is_adult())));
CREATE POLICY approvals_add ON approvals FOR INSERT WITH CHECK (in_household(household_id) AND for_member_id = current_member_id());
CREATE POLICY approvals_decide ON approvals FOR UPDATE USING (in_household(household_id) AND is_person()
  AND CASE audience WHEN 'adults' THEN is_adult() ELSE for_member_id = current_member_id() END) WITH CHECK (in_household(household_id));

-- Categories: who may edit them is a household setting, and only whoever added one changes who sees its tasks.
CREATE FUNCTION may_edit_categories() RETURNS boolean LANGUAGE sql STABLE
  RETURN can_change('tasks') AND coalesce((SELECT CASE current_member_role()
      WHEN 'owner' THEN true
      WHEN 'adult' THEN coalesce(h.settings ->> 'categoryEditors', 'adults') <> 'owner'
      WHEN 'teen' THEN coalesce(h.settings ->> 'categoryEditors', 'adults') = 'teens'
      ELSE false END FROM households h WHERE h.id = current_household_id()), false);
DROP POLICY categories_write ON task_categories;
CREATE POLICY categories_add ON task_categories FOR INSERT WITH CHECK (in_household(household_id) AND may_edit_categories()
  AND (is_person() OR coalesce((SELECT (h.settings ->> 'agentsMayCreateCategories')::boolean FROM households h WHERE h.id = current_household_id()), false)));
CREATE POLICY categories_change ON task_categories FOR UPDATE USING (in_household(household_id) AND may_edit_categories());

CREATE FUNCTION guard_category_visibility() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_scope() = 'member' AND NEW.visibility IS DISTINCT FROM OLD.visibility AND OLD.created_by IS DISTINCT FROM current_member_id()
     AND (current_member_role() <> 'owner'
       OR EXISTS (SELECT 1 FROM members m WHERE m.id = OLD.created_by AND m.deleted_at IS NULL)) THEN
    RAISE EXCEPTION 'Only the person who added this category can change who sees its tasks' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_category_visibility BEFORE UPDATE ON task_categories FOR EACH ROW EXECUTE FUNCTION guard_category_visibility();
