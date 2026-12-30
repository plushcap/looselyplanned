-- The order a person put the menu's pages in. Empty until they change it. A page it doesn't name, such as one added
-- since, goes after the page it follows in the usual order (menuOrder, in shared).
ALTER TABLE members ADD COLUMN menu_order text[] NOT NULL DEFAULT '{}' CHECK (cardinality(menu_order) <= 50);
