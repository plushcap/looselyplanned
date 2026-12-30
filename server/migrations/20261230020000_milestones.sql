-- Projects are planned in milestones: a part of the work with its own owners, target date, description and what makes it
-- complete. A milestone is no task: it is on nobody's list. A project also holds work items, which say what needs doing
-- before anyone has decided who does it or when. And a task can start on a day, and wait for others.

ALTER TABLE tasks ADD COLUMN start_on date, ADD CONSTRAINT tasks_start_before_due CHECK (start_on <= due_on);

ALTER TABLE projects DROP CONSTRAINT projects_status_check;
ALTER TABLE projects
  ADD CONSTRAINT projects_status_check CHECK (status IN ('planned', 'active', 'on_hold', 'done')),
  -- Since when it has been that. Not known for a change made before this column was here.
  ADD COLUMN status_since date,
  -- Who gets a new task that names nobody: whoever adds it, or nobody.
  ADD COLUMN default_assignee text NOT NULL DEFAULT 'creator' CHECK (default_assignee IN ('creator', 'nobody'));

CREATE TABLE milestones (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  project_id uuid NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  description text NOT NULL DEFAULT '',
  completed_when text NOT NULL DEFAULT '',
  target_date date,
  budget_planned_cents bigint CHECK (budget_planned_cents >= 0),
  rank text COLLATE "C" NOT NULL,
  completed_at timestamptz, completed_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid DEFAULT current_member_id(),
  UNIQUE (household_id, id),
  -- What is in a milestone points at both, so nothing can be in a milestone of another project.
  UNIQUE (household_id, project_id, id),
  FOREIGN KEY (household_id, project_id) REFERENCES projects (household_id, id) ON DELETE CASCADE
);
CREATE INDEX milestones_project ON milestones (project_id, rank);

CREATE TABLE milestone_members (
  id uuid NOT NULL DEFAULT uuidv7() UNIQUE,
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  milestone_id uuid NOT NULL, member_id uuid NOT NULL,
  PRIMARY KEY (milestone_id, member_id),
  FOREIGN KEY (household_id, milestone_id) REFERENCES milestones (household_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, member_id) REFERENCES members (household_id, id) ON DELETE CASCADE
);
CREATE INDEX ON milestone_members (member_id);

-- A task's place is on its link to the project: unlinked from one, it leaves that one's milestone with it.
ALTER TABLE task_projects ADD COLUMN milestone_id uuid,
  ADD UNIQUE (household_id, project_id, task_id),
  ADD FOREIGN KEY (household_id, project_id, milestone_id) REFERENCES milestones (household_id, project_id, id)
    ON DELETE SET NULL (milestone_id);
CREATE INDEX task_projects_milestone ON task_projects (milestone_id) WHERE milestone_id IS NOT NULL;
ALTER TABLE project_purchases ADD COLUMN milestone_id uuid,
  ADD FOREIGN KEY (household_id, project_id, milestone_id) REFERENCES milestones (household_id, project_id, id)
    ON DELETE SET NULL (milestone_id);
CREATE INDEX project_purchases_milestone ON project_purchases (milestone_id) WHERE milestone_id IS NOT NULL;
ALTER TABLE budget_lines ADD COLUMN milestone_id uuid,
  ADD CHECK (milestone_id IS NULL OR project_id IS NOT NULL),
  ADD FOREIGN KEY (household_id, project_id, milestone_id) REFERENCES milestones (household_id, project_id, id)
    ON DELETE SET NULL (milestone_id);
CREATE INDEX budget_lines_milestone ON budget_lines (milestone_id) WHERE milestone_id IS NOT NULL;

CREATE TABLE work_items (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  project_id uuid NOT NULL,
  -- In a milestone, or part of a task, whose milestone is then its own. Or neither.
  milestone_id uuid, task_id uuid,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  details text NOT NULL DEFAULT '',
  done_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid DEFAULT current_member_id(),
  UNIQUE (household_id, id),
  CHECK (num_nonnulls(milestone_id, task_id) <= 1),
  FOREIGN KEY (household_id, project_id) REFERENCES projects (household_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, project_id, milestone_id) REFERENCES milestones (household_id, project_id, id)
    ON DELETE SET NULL (milestone_id),
  FOREIGN KEY (household_id, project_id, task_id) REFERENCES task_projects (household_id, project_id, task_id)
    ON DELETE SET NULL (task_id)
);
CREATE INDEX work_items_project ON work_items (project_id);
CREATE INDEX work_items_milestone ON work_items (milestone_id) WHERE milestone_id IS NOT NULL;
CREATE INDEX work_items_task ON work_items (task_id) WHERE task_id IS NOT NULL;

-- A task that can't start until another task, or a whole milestone, is done.
CREATE TABLE task_waits (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  task_id uuid NOT NULL,
  on_task_id uuid, on_milestone_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  UNIQUE NULLS NOT DISTINCT (task_id, on_task_id, on_milestone_id),
  CHECK (num_nonnulls(on_task_id, on_milestone_id) = 1),
  CHECK (task_id <> on_task_id),
  FOREIGN KEY (household_id, task_id) REFERENCES tasks (household_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, on_task_id) REFERENCES tasks (household_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, on_milestone_id) REFERENCES milestones (household_id, id) ON DELETE CASCADE
);
CREATE INDEX task_waits_on_task ON task_waits (on_task_id) WHERE on_task_id IS NOT NULL;
CREATE INDEX task_waits_on_milestone ON task_waits (on_milestone_id) WHERE on_milestone_id IS NOT NULL;

CREATE TRIGGER touch BEFORE UPDATE ON milestones FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER touch BEFORE UPDATE ON work_items FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['milestones', 'milestone_members', 'work_items', 'task_waits'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY system_jobs ON %I USING (is_system() AND household_id = current_household_id()) WITH CHECK (is_system() AND household_id = current_household_id())', t);
  END LOOP;
END $$;

-- A milestone follows its project: whoever sees one sees the other. The project's own policy answers in the EXISTS.
CREATE POLICY part_read ON milestones FOR SELECT
  USING (in_household(household_id) AND EXISTS (SELECT 1 FROM projects p WHERE p.id = project_id));
CREATE POLICY part_insert ON milestones FOR INSERT
  WITH CHECK (in_household(household_id) AND access_to('projects') = 'all' AND EXISTS (SELECT 1 FROM projects p WHERE p.id = project_id));
CREATE POLICY part_update ON milestones FOR UPDATE
  USING (in_household(household_id) AND access_to('projects') = 'all' AND EXISTS (SELECT 1 FROM projects p WHERE p.id = project_id))
  WITH CHECK (in_household(household_id) AND access_to('projects') = 'all' AND EXISTS (SELECT 1 FROM projects p WHERE p.id = project_id));
CREATE POLICY part_delete ON milestones FOR DELETE
  USING (in_household(household_id) AND access_to('projects') = 'all' AND EXISTS (SELECT 1 FROM projects p WHERE p.id = project_id));

CREATE POLICY link_read ON milestone_members FOR SELECT
  USING (in_household(household_id) AND EXISTS (SELECT 1 FROM milestones m WHERE m.id = milestone_id));
CREATE POLICY link_insert ON milestone_members FOR INSERT
  WITH CHECK (in_household(household_id) AND access_to('projects') = 'all' AND EXISTS (SELECT 1 FROM milestones m WHERE m.id = milestone_id));
CREATE POLICY link_delete ON milestone_members FOR DELETE
  USING (in_household(household_id) AND access_to('projects') = 'all' AND EXISTS (SELECT 1 FROM milestones m WHERE m.id = milestone_id));

-- Part of a task, a work item shows only to who sees the task too: it would tell of one that is hidden from them.
CREATE POLICY part_read ON work_items FOR SELECT
  USING (in_household(household_id) AND EXISTS (SELECT 1 FROM projects p WHERE p.id = project_id)
    AND (task_id IS NULL OR EXISTS (SELECT 1 FROM tasks t WHERE t.id = task_id)));
CREATE POLICY part_insert ON work_items FOR INSERT
  WITH CHECK (in_household(household_id) AND access_to('projects') = 'all' AND EXISTS (SELECT 1 FROM projects p WHERE p.id = project_id)
    AND (task_id IS NULL OR EXISTS (SELECT 1 FROM tasks t WHERE t.id = task_id)));
CREATE POLICY part_update ON work_items FOR UPDATE
  USING (in_household(household_id) AND access_to('projects') = 'all' AND EXISTS (SELECT 1 FROM projects p WHERE p.id = project_id)
    AND (task_id IS NULL OR EXISTS (SELECT 1 FROM tasks t WHERE t.id = task_id)))
  WITH CHECK (in_household(household_id) AND access_to('projects') = 'all' AND EXISTS (SELECT 1 FROM projects p WHERE p.id = project_id)
    AND (task_id IS NULL OR EXISTS (SELECT 1 FROM tasks t WHERE t.id = task_id)));
CREATE POLICY part_delete ON work_items FOR DELETE
  USING (in_household(household_id) AND access_to('projects') = 'all' AND EXISTS (SELECT 1 FROM projects p WHERE p.id = project_id)
    AND (task_id IS NULL OR EXISTS (SELECT 1 FROM tasks t WHERE t.id = task_id)));

-- A wait shows only when both ends do, like any link.
CREATE POLICY link_read ON task_waits FOR SELECT
  USING (in_household(household_id) AND EXISTS (SELECT 1 FROM tasks t WHERE t.id = task_id)
    AND (on_task_id IS NULL OR EXISTS (SELECT 1 FROM tasks t WHERE t.id = on_task_id))
    AND (on_milestone_id IS NULL OR EXISTS (SELECT 1 FROM milestones m WHERE m.id = on_milestone_id)));
CREATE POLICY link_insert ON task_waits FOR INSERT
  WITH CHECK (in_household(household_id) AND can_change('tasks') AND EXISTS (SELECT 1 FROM tasks t WHERE t.id = task_id)
    AND (on_task_id IS NULL OR EXISTS (SELECT 1 FROM tasks t WHERE t.id = on_task_id))
    AND (on_milestone_id IS NULL OR EXISTS (SELECT 1 FROM milestones m WHERE m.id = on_milestone_id)));
CREATE POLICY link_delete ON task_waits FOR DELETE
  USING (in_household(household_id) AND can_change('tasks') AND EXISTS (SELECT 1 FROM tasks t WHERE t.id = task_id)
    AND (on_task_id IS NULL OR EXISTS (SELECT 1 FROM tasks t WHERE t.id = on_task_id))
    AND (on_milestone_id IS NULL OR EXISTS (SELECT 1 FROM milestones m WHERE m.id = on_milestone_id)));
