-- An approval's input can hold a whole file, or text marked private. It is sealed now, with a short
-- summary in the clear for whoever decides. Requests still waiting can't be sealed here, so they expire.
ALTER TABLE approvals ADD COLUMN input_sealed text, ADD COLUMN summary jsonb NOT NULL DEFAULT '[]';
UPDATE agent_activity SET outcome = 'expired' WHERE id IN (SELECT agent_activity_id FROM approvals WHERE status = 'pending');
UPDATE approvals SET status = 'expired' WHERE status = 'pending';
UPDATE approvals SET input_sealed = '';
ALTER TABLE approvals DROP COLUMN input, ALTER COLUMN input_sealed SET NOT NULL;
