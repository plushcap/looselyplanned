-- One manual order per list. Moving a task in Mine changes only that person's Mine; moving it in Everyone changes
-- Everyone. A task without a place of its own in a list keeps its order from tasks.rank, in the same key space.
CREATE TABLE task_ranks (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  task_id uuid NOT NULL,
  -- Whose Mine this is. Null is Everyone.
  member_id uuid,
  rank text COLLATE "C" NOT NULL,
  UNIQUE (household_id, id),
  UNIQUE NULLS NOT DISTINCT (task_id, member_id),
  FOREIGN KEY (household_id, task_id) REFERENCES tasks (household_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, member_id) REFERENCES members (household_id, id) ON DELETE CASCADE
);
CREATE INDEX task_ranks_member ON task_ranks (member_id);
ALTER TABLE task_ranks ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_ranks FORCE ROW LEVEL SECURITY;
-- A place shows when its task does. Someone's Mine is theirs alone to see and change. Jobs, and work done for everyone in
-- elevate, see every place: to put a new task last in every list, and to carry places on to a repeat.
CREATE POLICY task_ranks_read ON task_ranks FOR SELECT USING (in_household(household_id)
  AND (member_id IS NULL OR member_id = current_member_id() OR is_system()) AND EXISTS (SELECT 1 FROM tasks t WHERE t.id = task_id));
CREATE POLICY task_ranks_write ON task_ranks USING (in_household(household_id) AND can_change('tasks')
  AND (member_id IS NULL OR member_id = current_member_id() OR is_system()) AND EXISTS (SELECT 1 FROM tasks t WHERE t.id = task_id));
