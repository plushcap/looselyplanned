-- Which of a doctor's jobs is at the practice shown as theirs. One who works at several has the one that was chosen; until
-- one is, it is the first. More than one can be marked after a merge, and then the first of those is it.
ALTER TABLE contact_employment ADD COLUMN is_main_practice boolean NOT NULL DEFAULT false;
