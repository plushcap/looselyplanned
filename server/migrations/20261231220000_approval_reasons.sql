-- What a request would do is worked out from its sealed input when it is read, with the names its reader may see. Only why
-- it was asked is kept with it, in fixed words and counts.
ALTER TABLE approvals DROP COLUMN summary, ADD COLUMN reason text NOT NULL DEFAULT '';
