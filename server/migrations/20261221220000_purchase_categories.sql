-- Purchases sit in categories the Owner keeps: homes, vehicles, appliances and so on. They take the place of the free
-- text type, which nobody could tidy.

CREATE TABLE purchase_categories (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  household_id uuid NOT NULL DEFAULT current_household_id() REFERENCES households(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
  icon text NOT NULL DEFAULT 'package',
  -- What it holds. A property has an address and closing papers, where an item has a serial number and a receipt.
  kind text NOT NULL DEFAULT 'item' CHECK (kind IN ('item', 'property')),
  rank text COLLATE "C" NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid DEFAULT current_member_id(), deleted_at timestamptz,
  UNIQUE (household_id, id)
);
CREATE UNIQUE INDEX purchase_categories_name ON purchase_categories (household_id, lower(name)) WHERE deleted_at IS NULL;
CREATE TRIGGER touch BEFORE UPDATE ON purchase_categories FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

ALTER TABLE purchase_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_categories FORCE ROW LEVEL SECURITY;
CREATE POLICY system_jobs ON purchase_categories USING (is_system() AND household_id = current_household_id())
  WITH CHECK (is_system() AND household_id = current_household_id());
-- Whoever sees purchases sees their categories. Only the Owner changes them, and the Owner's agent adds one only where
-- the household lets agents add categories.
CREATE POLICY categories_read ON purchase_categories FOR SELECT USING (in_household(household_id)
  AND access_to('purchases') IN ('all', 'view'));
CREATE POLICY categories_add ON purchase_categories FOR INSERT WITH CHECK (in_household(household_id)
  AND can_change('purchases') AND current_member_role() = 'owner'
  AND (is_person() OR coalesce((SELECT (h.settings ->> 'agentsMayCreateCategories')::boolean FROM households h
    WHERE h.id = current_household_id()), false)));
CREATE POLICY categories_change ON purchase_categories FOR UPDATE USING (in_household(household_id)
  AND can_change('purchases') AND current_member_role() = 'owner');

ALTER TABLE purchases ADD COLUMN category_id uuid,
  ADD FOREIGN KEY (household_id, category_id) REFERENCES purchase_categories (household_id, id) ON DELETE SET NULL (category_id);
CREATE INDEX purchases_category ON purchases (category_id);

-- The categories every household starts with. New households get the same from the server.
INSERT INTO purchase_categories (household_id, name, icon, kind, rank, created_by)
SELECT h.id, c.name, c.icon, c.kind, c.rank, NULL FROM households h CROSS JOIN (VALUES
  ('Homes', 'house', 'property', 'a0'), ('Vehicles', 'car', 'item', 'a1'), ('Appliances', 'refrigerator', 'item', 'a2'),
  ('Electronics', 'laptop', 'item', 'a3'), ('Furniture', 'sofa', 'item', 'a4'), ('Tools', 'wrench', 'item', 'a5'),
  ('Outdoor', 'trees', 'item', 'a6')
) c(name, icon, kind, rank);

-- A type that names one of those, in the singular or among other words ("Kitchen appliance"), becomes it. Homes only
-- when the type says just that: a home theater is not a home. Any other type becomes a category of its own.
UPDATE purchases p SET category_id = c.id FROM purchase_categories c
WHERE c.household_id = p.household_id AND CASE c.name
  WHEN 'Homes' THEN lower(btrim(p.type, E' \t\r\n')) IN ('home', 'homes', 'house', 'houses', 'property', 'real estate')
  -- One word at most: the first category in order that the type names.
  ELSE c.rank = (SELECT min(x.rank) FROM purchase_categories x WHERE x.household_id = p.household_id AND x.name <> 'Homes'
    AND p.type ~* ('\m' || rtrim(x.name, 's') || 's?\M')) END;
WITH types AS (
  SELECT household_id, min(btrim(type, E' \t\r\n')) AS name, row_number() OVER (PARTITION BY household_id ORDER BY lower(btrim(type, E' \t\r\n'))) AS n
  FROM purchases WHERE category_id IS NULL AND deleted_at IS NULL AND lower(btrim(type, E' \t\r\n')) NOT IN ('', 'other')
  GROUP BY household_id, lower(btrim(type, E' \t\r\n'))
)
-- They rank after the ones above, in keys the server can put others between: 'b' and two digits, then 'c' and three.
INSERT INTO purchase_categories (household_id, name, rank, created_by)
SELECT household_id, name, CASE WHEN n < 100 THEN 'b' || lpad(n::text, 2, '0') ELSE 'c' || lpad(n::text, 3, '0') END, NULL
FROM types;
UPDATE purchases p SET category_id = c.id FROM purchase_categories c
WHERE p.category_id IS NULL AND c.household_id = p.household_id AND lower(c.name) = lower(btrim(p.type, E' \t\r\n'));
ALTER TABLE purchases DROP COLUMN type;

-- The papers a home, or a car, comes with.
ALTER TABLE documents DROP CONSTRAINT documents_kind_check,
  ADD CONSTRAINT documents_kind_check CHECK (kind IN ('receipt', 'warranty', 'manual', 'closing', 'deed', 'contract',
    'inspection', 'loan', 'insurance', 'id', 'health', 'photo', 'other'));
