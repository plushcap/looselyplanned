/** One Owner keeps the settings, the backups and who is in the household. Everyone sees and changes the rest alike. */
export const ROLES = ['owner', 'member'] as const;
export type Role = (typeof ROLES)[number];
export const ACCESS_LEVELS = ['none', 'view', 'all'] as const;
export type AccessLevel = (typeof ACCESS_LEVELS)[number];

/** What a client of an agent is granted one by one, and the settings, which only the Owner has. */
export const AREAS = {
  tasks: 'Tasks',
  projects: 'Projects',
  trips: 'Trips',
  purchases: 'Purchases',
  autos: 'Autos',
  stuff: 'House and Stuff',
  shared_contacts: 'Contacts',
  documents: 'Documents',
  family: 'Family details and IDs',
  health: 'Fitness and Healthcare',
  settings: 'Settings',
} as const;
export type Area = keyof typeof AREAS;
export const AREA_NAMES = Object.keys(AREAS) as Area[];
/** What a person reaches. access_to() in the database says the same. */
export const accessOf = (role: Role): Record<Area, AccessLevel> =>
  Object.fromEntries(AREA_NAMES.map((a) => [a, a === 'settings' && role !== 'owner' ? 'none' : 'all'])) as Record<
    Area,
    AccessLevel
  >;

export const PRIORITIES = ['high', 'medium', 'low'] as const;
export const ID_TYPES = {
  passport: 'Passport',
  global_entry: 'Global Entry',
  drivers_license: "Driver's license",
  social_security: 'Social Security',
  state_id: 'State ID',
  health_insurance: 'Insurance card',
  other: 'Other ID',
} as const;
export type IdType = keyof typeof ID_TYPES;
export const DEFAULT_CATEGORIES = ['Household', 'Work', 'Trips', 'Errands', 'School', 'Health'] as const;
export const PURCHASE_ICONS = [
  'package',
  'house',
  'car',
  'refrigerator',
  'laptop',
  'sofa',
  'wrench',
  'trees',
  'sailboat',
  'bike',
  'dumbbell',
  'music',
  'gem',
  'shirt',
  'baby',
  'paw-print',
] as const;
export type PurchaseIcon = (typeof PURCHASE_ICONS)[number];
/** The categories a new household starts with, for its purchases and its stuff alike. */
export const DEFAULT_PURCHASE_CATEGORIES = [
  ['Appliances', 'refrigerator'],
  ['Electronics', 'laptop'],
  ['Furniture', 'sofa'],
  ['Tools', 'wrench'],
  ['Outdoor', 'trees'],
  ['Vehicles', 'car'],
] as const satisfies readonly (readonly [string, PurchaseIcon])[];
/** What a household keeps and looks after. They are one table, and each has pages of its own. */
export const ASSET_KINDS = ['auto', 'house', 'stuff'] as const;
export type AssetKind = (typeof ASSET_KINDS)[number];
/** Where the page of each is. */
export const ASSET_PATHS = { auto: '/autos', house: '/house', stuff: '/stuff' } as const satisfies Record<
  AssetKind,
  string
>;
/** Where a thing is now: in use, put away, or sold, given or thrown away. */
export const ASSET_STATUSES = { in_use: 'In use', stored: 'Stored', gone: 'Gone' } as const;
export type AssetStatus = keyof typeof ASSET_STATUSES;
/** What a person or an agent may say a file is. ID scans and health files are set apart by where they are added. */
export const FILE_KINDS = [
  'receipt',
  'warranty',
  'manual',
  'closing',
  'deed',
  'contract',
  'inspection',
  'loan',
  'insurance',
  'photo',
  'other',
] as const;
/** The contact tags a new household starts with. */
export const DEFAULT_CONTACT_TAGS = [
  ['family', 'Family'],
  ['friends', 'Friends'],
  ['neighbors', 'Neighbors'],
  ['work', 'Work'],
  ['school', 'School'],
  ['medical', 'Medical'],
  ['home-services', 'Home services'],
] as const;
/** The kinds of relationship a new household starts with: key, label, inverse key, category. Read "<from> is the <label> <to>". */
export const DEFAULT_RELATIONSHIP_TYPES = [
  ['parent-of', 'Parent of', 'child-of', 'family'],
  ['child-of', 'Child of', 'parent-of', 'family'],
  ['sibling-of', 'Sibling of', 'sibling-of', 'family'],
  ['spouse-of', 'Spouse of', 'spouse-of', 'family'],
  ['partner-of', 'Partner of', 'partner-of', 'family'],
  ['grandparent-of', 'Grandparent of', 'grandchild-of', 'family'],
  ['grandchild-of', 'Grandchild of', 'grandparent-of', 'family'],
  ['aunt-uncle-of', 'Aunt or uncle of', 'niece-nephew-of', 'family'],
  ['niece-nephew-of', 'Niece or nephew of', 'aunt-uncle-of', 'family'],
  ['cousin-of', 'Cousin of', 'cousin-of', 'family'],
  ['in-law-of', 'In-law of', 'in-law-of', 'family'],
  ['step-parent-of', 'Step-parent of', 'step-child-of', 'family'],
  ['step-child-of', 'Step-child of', 'step-parent-of', 'family'],
  ['friend-of', 'Friend of', 'friend-of', 'social'],
  ['neighbor-of', 'Neighbor of', 'neighbor-of', 'social'],
  ['coworker-of', 'Coworker of', 'coworker-of', 'professional'],
  ['provider-of', 'Service provider to', 'client-of', 'service'],
  ['client-of', 'Client of', 'provider-of', 'service'],
] as const;
export interface HouseholdSettings {
  agentsAskBeforeDelete: boolean;
  agentsMayCreateCategories: boolean;
}
export const DEFAULT_SETTINGS: HouseholdSettings = {
  agentsAskBeforeDelete: true,
  agentsMayCreateCategories: false,
};

/** The menu's pages, in the usual order. A new page goes where it belongs here, and lands there in everyone's own order. */
export const MENU = [
  'home',
  'calendar',
  'tasks',
  'projects',
  'trips',
  'purchases',
  'autos',
  'stuff',
  'house',
  'contacts',
  'documents',
  'family',
  'health',
  'fitness',
  'settings',
] as const;
export type MenuPage = (typeof MENU)[number];
/**
 * Every page once, in the order a person saved. One they never placed goes after the page it follows in the usual order,
 * and one that no longer exists is left out.
 */
export function menuOrder(saved: readonly string[], usual: readonly MenuPage[] = MENU): MenuPage[] {
  const order = [...new Set(saved)].filter((p): p is MenuPage => (usual as readonly string[]).includes(p));
  usual.forEach((page, i) => {
    if (!order.includes(page)) order.splice(i ? order.indexOf(usual[i - 1]!) + 1 : 0, 0, page);
  });
  return order;
}

/** A web address as someone types one, with or without its https. "a.test:8443" starts with a host, not a scheme. */
export const withScheme = (typed: string): string => {
  const t = typed.trim();
  return !t || /^(\/|[a-z][a-z0-9+.-]*:(?!\d))/i.test(t) ? t : `https://${t}`;
};
