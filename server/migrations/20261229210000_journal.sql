-- A daily journal in Health: how a day went, in topics a person makes their own. A topic holds numbers (stress, coffees)
-- and tags (late coffee, slept in a hotel), and a day has any of them, with notes. Read beside what a tracker measured,
-- it shows what tends to go with a good night and what doesn't.
--
-- A journal is its person's: only they write in it, and their assistant. Others see it only once they share it. A tag or
-- a number marked just_me stays theirs even then, and their own assistant never sees it, nor that it exists.

CREATE FUNCTION keeps_journal(person uuid) RETURNS boolean LANGUAGE sql STABLE
  RETURN person = current_member_id() AND can_change('health');

-- One a person who has started one, and who sees it. The rest of the tables ask this one who may read.
CREATE TABLE journals (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  member_id uuid NOT NULL,
  visibility item_visibility NOT NULL DEFAULT 'only_me' CHECK (visibility IN ('only_me', 'person_and_adults')),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  UNIQUE (household_id, member_id),
  FOREIGN KEY (household_id, member_id) REFERENCES members (household_id, id) ON DELETE CASCADE
);

CREATE TABLE journal_topics (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  member_id uuid NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  UNIQUE (household_id, member_id, id),
  FOREIGN KEY (household_id, member_id) REFERENCES journals (household_id, member_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX journal_topics_name ON journal_topics (member_id, lower(name));

-- What a day can have: a tag is there or not; a number is one of five steps; an offset is hours either way.
CREATE TABLE journal_items (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  member_id uuid NOT NULL,
  topic_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('tag', 'number', 'offset')),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  -- What the number means: "calm to very high", "cups".
  hint text NOT NULL DEFAULT '' CHECK (length(hint) <= 40),
  steps numeric[],
  -- Whether the last step stands for everything above it too.
  open_ended boolean NOT NULL DEFAULT false,
  -- What a day not looked over yet is offered: what the person usually has, what the day before had, or,
  -- for a tag, that a tracker recorded a workout.
  suggest text NOT NULL DEFAULT 'none' CHECK (suggest IN ('none', 'usual', 'day_before', 'workout')),
  just_me boolean NOT NULL DEFAULT false,
  -- Since when a day offers it: a day looked over before that says nothing about it.
  offered_at timestamptz NOT NULL DEFAULT now(),
  -- No longer offered. Its days are kept.
  put_away_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  UNIQUE (household_id, member_id, id),
  CHECK (CASE WHEN kind = 'number' THEN steps IS NOT NULL AND cardinality(steps) = 5 AND array_position(steps, NULL) IS NULL
    AND steps[1] < steps[2] AND steps[2] < steps[3] AND steps[3] < steps[4] AND steps[4] < steps[5]
    ELSE steps IS NULL AND NOT open_ended END),
  CHECK (CASE WHEN kind = 'tag' THEN suggest IN ('none', 'workout') AND hint = '' ELSE suggest <> 'workout' END),
  FOREIGN KEY (household_id, member_id, topic_id) REFERENCES journal_topics (household_id, member_id, id) ON DELETE CASCADE
);
CREATE INDEX journal_items_topic ON journal_items (topic_id);
-- Apart, so that a name an assistant can't see never refuses one it asks for, which would give it away.
CREATE UNIQUE INDEX journal_items_name ON journal_items (member_id, lower(name)) WHERE NOT just_me;
CREATE UNIQUE INDEX journal_items_private_name ON journal_items (member_id, lower(name)) WHERE just_me;

CREATE TABLE journal_entries (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  member_id uuid NOT NULL,
  item_id uuid NOT NULL,
  entry_date date NOT NULL,
  -- Nothing for a tag, which is on the day by being here.
  value numeric,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  UNIQUE (item_id, entry_date),
  FOREIGN KEY (household_id, member_id, item_id) REFERENCES journal_items (household_id, member_id, id) ON DELETE CASCADE
);
CREATE INDEX journal_entries_day ON journal_entries (member_id, entry_date);

-- What a day offered and the person turned down, so it isn't offered on that day again.
CREATE TABLE journal_declined (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  member_id uuid NOT NULL,
  item_id uuid NOT NULL,
  entry_date date NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  UNIQUE (item_id, entry_date),
  FOREIGN KEY (household_id, member_id, item_id) REFERENCES journal_items (household_id, member_id, id) ON DELETE CASCADE
);
CREATE INDEX journal_declined_day ON journal_declined (member_id, entry_date);

-- The person's words, or their assistant's under its own name, with what it changed that day so it can be undone.
CREATE TABLE journal_notes (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  member_id uuid NOT NULL,
  entry_date date NOT NULL,
  body text NOT NULL DEFAULT '' CHECK (length(body) <= 10000),
  agent_name text CHECK (length(agent_name) BETWEEN 1 AND 40),
  changes jsonb CHECK (jsonb_typeof(changes) = 'array' AND jsonb_array_length(changes) <= 200),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  CHECK (body <> '' OR (agent_name IS NOT NULL AND changes IS NOT NULL)),
  CHECK (changes IS NULL OR agent_name IS NOT NULL),
  FOREIGN KEY (household_id, member_id) REFERENCES journals (household_id, member_id) ON DELETE CASCADE
);
CREATE INDEX journal_notes_day ON journal_notes (member_id, entry_date);

-- The days a person looked over and said are right. Only these are compared with sleep and recovery: on them, a tag that
-- isn't there means no.
CREATE TABLE journal_reviews (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  member_id uuid NOT NULL,
  entry_date date NOT NULL,
  -- As of when the day was looked over: when the page the person called right was drawn.
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  UNIQUE (member_id, entry_date),
  FOREIGN KEY (household_id, member_id) REFERENCES journals (household_id, member_id) ON DELETE CASCADE
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['journals', 'journal_topics', 'journal_items', 'journal_entries', 'journal_declined', 'journal_notes', 'journal_reviews'] LOOP
    IF t NOT IN ('journal_declined', 'journal_reviews') THEN
      EXECUTE format('CREATE TRIGGER touch BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION touch_updated_at()', t);
    END IF;
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY system_jobs ON %I USING (is_system() AND household_id = current_household_id()) WITH CHECK (is_system() AND household_id = current_household_id())', t);
  END LOOP;
END $$;

-- Starting a journal, and who sees it, are the person's to say, never their assistant's.
CREATE POLICY read ON journals FOR SELECT USING (in_household(household_id) AND can_see_health(member_id, visibility));
CREATE POLICY write_insert ON journals FOR INSERT WITH CHECK (in_household(household_id) AND is_person() AND keeps_journal(member_id));
CREATE POLICY write_update ON journals FOR UPDATE USING (in_household(household_id) AND is_person() AND keeps_journal(member_id))
  WITH CHECK (in_household(household_id) AND is_person() AND keeps_journal(member_id));

-- The lists below are read once for a query, not once for each row.
CREATE POLICY read ON journal_topics FOR SELECT USING (in_household(household_id) AND member_id IN (SELECT j.member_id FROM journals j));
CREATE POLICY write_insert ON journal_topics FOR INSERT WITH CHECK (in_household(household_id) AND keeps_journal(member_id));
CREATE POLICY write_update ON journal_topics FOR UPDATE USING (in_household(household_id) AND keeps_journal(member_id))
  WITH CHECK (in_household(household_id) AND keeps_journal(member_id));
-- With a topic goes what is in it, which an assistant may not know all of.
CREATE POLICY write_delete ON journal_topics FOR DELETE USING (in_household(household_id) AND is_person() AND keeps_journal(member_id));

CREATE POLICY read ON journal_items FOR SELECT USING (in_household(household_id)
  AND member_id IN (SELECT j.member_id FROM journals j)
  AND (NOT just_me OR (is_person() AND member_id = current_member_id())));
CREATE POLICY write_insert ON journal_items FOR INSERT
  WITH CHECK (in_household(household_id) AND keeps_journal(member_id) AND (NOT just_me OR is_person()));
CREATE POLICY write_update ON journal_items FOR UPDATE
  USING (in_household(household_id) AND keeps_journal(member_id) AND (NOT just_me OR is_person()))
  WITH CHECK (in_household(household_id) AND keeps_journal(member_id) AND (NOT just_me OR is_person()));
CREATE POLICY write_delete ON journal_items FOR DELETE
  USING (in_household(household_id) AND keeps_journal(member_id) AND (NOT just_me OR is_person()));

CREATE POLICY read ON journal_entries FOR SELECT USING (in_household(household_id) AND item_id IN (SELECT i.id FROM journal_items i));
CREATE POLICY write_insert ON journal_entries FOR INSERT
  WITH CHECK (in_household(household_id) AND keeps_journal(member_id) AND item_id IN (SELECT i.id FROM journal_items i));
CREATE POLICY write_update ON journal_entries FOR UPDATE
  USING (in_household(household_id) AND keeps_journal(member_id) AND item_id IN (SELECT i.id FROM journal_items i))
  WITH CHECK (in_household(household_id) AND keeps_journal(member_id) AND item_id IN (SELECT i.id FROM journal_items i));
CREATE POLICY write_delete ON journal_entries FOR DELETE
  USING (in_household(household_id) AND keeps_journal(member_id) AND item_id IN (SELECT i.id FROM journal_items i));

CREATE POLICY read ON journal_declined FOR SELECT USING (in_household(household_id) AND item_id IN (SELECT i.id FROM journal_items i));
CREATE POLICY write_insert ON journal_declined FOR INSERT
  WITH CHECK (in_household(household_id) AND keeps_journal(member_id) AND item_id IN (SELECT i.id FROM journal_items i));
CREATE POLICY write_delete ON journal_declined FOR DELETE
  USING (in_household(household_id) AND keeps_journal(member_id) AND item_id IN (SELECT i.id FROM journal_items i));

-- An assistant writes only under its own name, and never touches the person's words.
CREATE POLICY read ON journal_notes FOR SELECT USING (in_household(household_id) AND member_id IN (SELECT j.member_id FROM journals j));
CREATE POLICY write_insert ON journal_notes FOR INSERT
  WITH CHECK (in_household(household_id) AND keeps_journal(member_id) AND (agent_name IS NULL) = is_person());
CREATE POLICY write_update ON journal_notes FOR UPDATE
  USING (in_household(household_id) AND keeps_journal(member_id) AND (agent_name IS NULL) = is_person())
  WITH CHECK (in_household(household_id) AND keeps_journal(member_id) AND (agent_name IS NULL) = is_person());
CREATE POLICY write_delete ON journal_notes FOR DELETE
  USING (in_household(household_id) AND keeps_journal(member_id) AND (is_person() OR agent_name IS NOT NULL));

-- An assistant can't say a day is right. What it adds to one sends the day back to be looked over, so it may take that away.
CREATE POLICY read ON journal_reviews FOR SELECT USING (in_household(household_id) AND member_id IN (SELECT j.member_id FROM journals j));
CREATE POLICY write_insert ON journal_reviews FOR INSERT
  WITH CHECK (in_household(household_id) AND is_person() AND keeps_journal(member_id));
CREATE POLICY write_delete ON journal_reviews FOR DELETE USING (in_household(household_id) AND keeps_journal(member_id));
