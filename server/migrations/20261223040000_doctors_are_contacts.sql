-- Every doctor, clinic, lab and program in Health is a shared contact. Health keeps only what it alone needs to know
-- about one (what kind it is, a lab's CLIA number), and the contact holds the name and how to reach them. Before this, one
-- could be in Health with no contact, so it couldn't be found, called or changed from Contacts.

-- A page to book an appointment on is a way to reach someone, beside their website.
ALTER TABLE contact_methods DROP CONSTRAINT contact_methods_kind_check;
ALTER TABLE contact_methods ADD CONSTRAINT contact_methods_kind_check
  CHECK (kind IN ('phone', 'email', 'url', 'booking', 'social', 'messaging', 'other'));

-- The directory gains both links, after the columns it has.
CREATE OR REPLACE VIEW contact_directory WITH (security_invoker = true) AS
SELECT c.id, c.key, c.display_name, c.kind, c.tags, c.is_favorite, c.visibility, c.nickname,
       c.photo_key IS NOT NULL AS has_photo,
       (SELECT o.display_name FROM contact_employment e JOIN contacts o ON o.id = e.organization_id AND o.deleted_at IS NULL
         WHERE e.contact_id = c.id AND e.is_current ORDER BY e.created_at LIMIT 1) AS employer,
       (SELECT nullif(e.job_title, '') FROM contact_employment e
         WHERE e.contact_id = c.id AND e.is_current AND e.job_title <> '' ORDER BY e.created_at LIMIT 1) AS job_title,
       (SELECT m.value FROM contact_methods m WHERE m.contact_id = c.id AND m.kind = 'phone'
         ORDER BY m.is_primary DESC, m.sort_order NULLS LAST, m.created_at LIMIT 1) AS phone,
       (SELECT m.value FROM contact_methods m WHERE m.contact_id = c.id AND m.kind = 'email'
         ORDER BY m.is_primary DESC, m.sort_order NULLS LAST, m.created_at LIMIT 1) AS email,
       (SELECT nullif(a.city, '') FROM contact_addresses a WHERE a.contact_id = c.id AND a.city <> ''
         ORDER BY a.is_primary DESC, a.created_at LIMIT 1) AS city,
       h.name AS household,
       (SELECT count(*) FROM contact_methods m WHERE m.contact_id = c.id)::integer AS method_count,
       (SELECT m.value FROM contact_methods m WHERE m.contact_id = c.id AND m.kind = 'url'
         ORDER BY m.is_primary DESC, m.sort_order NULLS LAST, m.created_at LIMIT 1) AS website,
       (SELECT m.value FROM contact_methods m WHERE m.contact_id = c.id AND m.kind = 'booking'
         ORDER BY m.is_primary DESC, m.sort_order NULLS LAST, m.created_at LIMIT 1) AS booking
FROM contacts c
LEFT JOIN contact_households h ON h.id = c.contact_household_id
WHERE c.deleted_at IS NULL AND c.status = 'active';

-- Two providers that turn out to be one: every record that names the loser names the other, and someone who has both keeps
-- one place on their care team with what both said, seen by no more people than either was. False, changing nothing, when
-- one of someone's two is hidden from them and the other from everyone else: no one place could keep both hidden.
-- The caller's scope decides what it reaches, so the app calls it in the system scope once access has been checked.
CREATE FUNCTION merge_health_providers(keep uuid, loser uuid) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
  f record;
BEGIN
  IF EXISTS (SELECT 1 FROM health_care_team k JOIN health_care_team l ON l.member_id = k.member_id
      WHERE k.provider_id = keep AND l.provider_id = loser
        AND ARRAY[k.visibility::text, l.visibility::text] @> ARRAY['adults', 'only_me']) THEN
    RETURN false;
  END IF;
  UPDATE health_care_team k SET
      role = CASE k.role WHEN 'other' THEN l.role ELSE k.role END,
      is_primary = k.is_primary OR l.is_primary,
      started_on = least(k.started_on, l.started_on),
      ended_on = CASE WHEN k.ended_on IS NULL OR l.ended_on IS NULL THEN NULL ELSE greatest(k.ended_on, l.ended_on) END,
      notes = left(concat_ws(E'\n\n', nullif(k.notes, ''), nullif(nullif(l.notes, ''), k.notes)), 10000),
      visibility = CASE WHEN 'only_me' IN (k.visibility::text, l.visibility::text) THEN 'only_me'
        WHEN 'adults' IN (k.visibility::text, l.visibility::text) THEN 'adults'
        WHEN 'person_and_adults' IN (k.visibility::text, l.visibility::text) THEN 'person_and_adults'
        ELSE 'everyone' END::item_visibility
    FROM health_care_team l WHERE k.provider_id = keep AND l.provider_id = loser AND l.member_id = k.member_id;
  DELETE FROM health_care_team l USING health_care_team k
    WHERE l.provider_id = loser AND k.provider_id = keep AND k.member_id = l.member_id;
  FOR f IN SELECT c.conrelid::regclass AS tbl, a.attname AS col FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey) AND a.attname <> 'household_id'
      WHERE c.contype = 'f' AND c.confrelid = 'health_providers'::regclass LOOP
    EXECUTE format('UPDATE %s SET %I = $1 WHERE %I = $2', f.tbl, f.col, f.col) USING keep, loser;
  END LOOP;
  UPDATE health_providers k SET
      clia_number = coalesce(k.clia_number, l.clia_number),
      active = k.active OR l.active,
      aliases = (SELECT coalesce(array_agg(a ORDER BY n), '{}') FROM (
        SELECT a, min(n) AS n FROM unnest(k.aliases || l.name || l.aliases) WITH ORDINALITY u(a, n)
          WHERE a <> k.name GROUP BY a ORDER BY min(n) LIMIT 50) x),
      notes = left(concat_ws(E'\n\n', nullif(k.notes, ''), nullif(nullif(l.notes, ''), k.notes)), 10000)
    FROM health_providers l WHERE k.id = keep AND l.id = loser;
  UPDATE health_providers SET deleted_at = now() WHERE id = loser;
  RETURN true;
END $$;

-- The providers with no shared contact get one: the contact theirs was merged into, a shared contact of the same name
-- that no other provider has, or a new one. A private contact stays its owner's and is let go of, never shared here.
DO $$
DECLARE
  p record;
  found_id uuid;
  called text;
  bare text;
  last_part text;
  candidate text;
  n integer;
BEGIN
  FOR p IN SELECT hp.* FROM health_providers hp WHERE hp.deleted_at IS NULL AND hp.kind NOT IN ('device', 'self')
      AND NOT EXISTS (SELECT 1 FROM contacts c WHERE c.id = hp.contact_id AND c.deleted_at IS NULL
        AND c.visibility = 'everyone' AND c.status <> 'merged')
    ORDER BY hp.created_at, hp.id
  LOOP
    found_id := NULL;
    SELECT w.id INTO found_id FROM contacts c JOIN contacts w ON w.id = c.merged_into_id
      WHERE c.id = p.contact_id AND w.deleted_at IS NULL AND w.visibility = 'everyone' AND w.status <> 'merged';
    called := coalesce(nullif(btrim(left(btrim(p.name, E' \t\r\n'), 120)), ''), 'Unnamed');
    -- "Dr. Jo Rivera" and "Jo Rivera" are one name: a contact shows without its prefix.
    bare := regexp_replace(called, '^dr\.?\s+', '', 'i');
    IF found_id IS NULL THEN
      SELECT c.id INTO found_id FROM contacts c
        WHERE c.household_id = p.household_id AND c.deleted_at IS NULL AND c.visibility = 'everyone' AND c.status = 'active'
          AND c.kind = CASE p.kind WHEN 'physician' THEN 'person' ELSE 'organization' END
          AND lower(c.display_name) IN (lower(btrim(p.name)), CASE p.kind WHEN 'physician' THEN lower(bare) END)
          AND NOT EXISTS (SELECT 1 FROM health_providers o WHERE o.contact_id = c.id AND o.deleted_at IS NULL)
        ORDER BY c.created_at LIMIT 1;
    END IF;
    IF found_id IS NULL THEN
      -- A provider's key is a contact's but for its underscores. Shared contacts never share one.
      candidate := regexp_replace(p.key, '_', '-', 'g');
      n := 1;
      WHILE EXISTS (SELECT 1 FROM contacts c WHERE c.household_id = p.household_id AND c.key = candidate
        AND c.deleted_at IS NULL AND c.visibility = 'everyone') LOOP
        n := n + 1;
        candidate := btrim(left(regexp_replace(p.key, '_', '-', 'g'), 70), '-') || '-' || n;
      END LOOP;
      -- "Jo Rivera, MD": what follows the comma isn't the last name.
      last_part := substring(btrim(split_part(bare, ',', 1)) FROM '\S+$');
      INSERT INTO contacts (household_id, key, display_name, kind, prefix, first_name, last_name, suffix, tags, visibility,
          source, owner_id, created_by)
        VALUES (p.household_id, candidate, called,
          CASE p.kind WHEN 'physician' THEN 'person' ELSE 'organization' END,
          CASE WHEN p.kind = 'physician' AND p.name ~* '^\s*dr\.?\s' THEN 'Dr.' END,
          CASE WHEN p.kind = 'physician' THEN nullif(btrim(left(regexp_replace(btrim(split_part(bare, ',', 1)), '\S+$', ''), 80)), '') END,
          CASE WHEN p.kind = 'physician' THEN left(last_part, 80) END,
          CASE WHEN p.kind = 'physician' THEN nullif(btrim(left(btrim(substring(bare FROM ',(.*)$')), 20)), '') END,
          CASE WHEN EXISTS (SELECT 1 FROM contact_tags t WHERE t.household_id = p.household_id AND t.key = 'medical')
            THEN ARRAY['medical'] ELSE '{}'::text[] END,
          'everyone', 'manual',
          coalesce((SELECT m.id FROM members m WHERE m.household_id = p.household_id AND m.id = p.created_by),
            (SELECT m.id FROM members m WHERE m.household_id = p.household_id
            ORDER BY m.role = 'owner' DESC, m.deleted_at IS NULL DESC, m.created_at LIMIT 1)),
          p.created_by)
        RETURNING id INTO found_id;
    END IF;
    UPDATE health_providers SET contact_id = found_id WHERE id = p.id;
  END LOOP;
END $$;

-- A contact is one doctor. Merging two contacts used to leave the duplicate's provider behind, or two on one contact.
DO $$
DECLARE
  p record;
BEGIN
  FOR p IN SELECT x.id, x.keep FROM (SELECT id, first_value(id) OVER (PARTITION BY contact_id ORDER BY active DESC, created_at, id)
      AS keep FROM health_providers WHERE deleted_at IS NULL AND contact_id IS NOT NULL) x WHERE x.id <> x.keep LOOP
    PERFORM merge_health_providers(p.keep, p.id);
  END LOOP;
END $$;

-- One name, the contact's. The one Health had before is kept among its other names, which imports match on.
UPDATE health_providers p SET name = c.display_name,
    aliases = CASE WHEN p.name = ANY (p.aliases) OR cardinality(p.aliases) >= 50 THEN p.aliases ELSE p.aliases || p.name END
  FROM contacts c WHERE c.id = p.contact_id AND p.deleted_at IS NULL AND p.name <> c.display_name;

-- A device or the person themselves is nobody to call. Everything else living in Health has its contact.
ALTER TABLE health_providers ADD CONSTRAINT health_providers_are_contacts
  CHECK (deleted_at IS NOT NULL OR kind IN ('device', 'self') OR contact_id IS NOT NULL);
