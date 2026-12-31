-- What a request would do is worked out from its sealed input when it is read, with the names its reader may see. Kept
-- with it are what its action does and why it was asked, in fixed words and counts.
ALTER TABLE approvals DROP COLUMN summary, ADD COLUMN does text NOT NULL DEFAULT '', ADD COLUMN reason text NOT NULL DEFAULT '',
  -- A keyed hash of who asked for what, to know the same request sent again.
  ADD COLUMN same_as text,
  -- The input with the size of each file in place of the file, for one that has any: a list never opens those.
  ADD COLUMN outline_sealed text,
  -- What would be removed, one by one, for whoever decides to read, and a digest of what else has to be the same.
  ADD COLUMN gone_sealed text;
UPDATE approvals p SET does = x.summary FROM agent_activity x WHERE x.id = p.agent_activity_id;
-- One still waiting didn't say why, or all it would remove: the agent asks again.
WITH ended AS (UPDATE approvals SET status = 'expired' WHERE status = 'pending' RETURNING agent_activity_id)
UPDATE agent_activity SET outcome = 'expired' WHERE id IN (SELECT agent_activity_id FROM ended);
