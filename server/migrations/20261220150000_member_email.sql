-- An email address on a person's profile: where an invitation goes, and later anything else the app sends them. It shows
-- where the rest of the profile does, to the person and to whoever has Family.
ALTER TABLE member_profiles ADD COLUMN email text CHECK (length(email) <= 320);
