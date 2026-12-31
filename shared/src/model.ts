export const ROLES = ['owner', 'adult', 'teen', 'kid'] as const;
export type Role = (typeof ROLES)[number];
export const ACCESS_LEVELS = ['none', 'own', 'view', 'asks', 'all'] as const;
export type AccessLevel = (typeof ACCESS_LEVELS)[number];

/** The rows of the access matrix (Settings › Roles and agents), and the levels each may hold. */
export const AREAS = {
  tasks: { label: 'Tasks', levels: ['all', 'view', 'own', 'none'] },
  projects: { label: 'Projects', levels: ['all', 'view', 'none'] },
  trips: { label: 'Trips', levels: ['all', 'view', 'none'] },
  purchases: { label: 'Purchases', levels: ['all', 'view', 'none'] },
  autos: { label: 'Autos', levels: ['all', 'view', 'none'] },
  shared_contacts: { label: 'Shared contacts', levels: ['all', 'view', 'none'] },
  private_contacts: { label: 'Private contacts', levels: ['own', 'none'] },
  documents: { label: 'Documents', levels: ['all', 'view', 'own', 'none'] },
  family: { label: 'Family details and IDs', levels: ['all', 'own', 'none'] },
  health: { label: 'Fitness and Healthcare', levels: ['all', 'view', 'own', 'none'] },
  agent: { label: 'Named agent through MCP', levels: ['all', 'asks', 'none'] },
  settings: { label: 'Settings', levels: ['all', 'none'] },
} as const satisfies Record<string, { label: string; levels: readonly AccessLevel[] }>;
export type Area = keyof typeof AREAS;
export const AREA_NAMES = Object.keys(AREAS) as Area[];

export const DEFAULT_ACCESS: Record<Role, Record<Area, AccessLevel>> = {
  owner: {
    tasks: 'all',
    projects: 'all',
    trips: 'all',
    purchases: 'all',
    autos: 'all',
    shared_contacts: 'all',
    private_contacts: 'own',
    documents: 'all',
    family: 'all',
    health: 'all',
    agent: 'all',
    settings: 'all',
  },
  adult: {
    tasks: 'all',
    projects: 'all',
    trips: 'all',
    purchases: 'all',
    autos: 'all',
    shared_contacts: 'all',
    private_contacts: 'own',
    documents: 'all',
    family: 'all',
    health: 'all',
    agent: 'all',
    settings: 'none',
  },
  teen: {
    tasks: 'all',
    projects: 'all',
    trips: 'all',
    purchases: 'view',
    autos: 'view',
    shared_contacts: 'all',
    private_contacts: 'own',
    documents: 'own',
    family: 'own',
    health: 'own',
    agent: 'asks',
    settings: 'none',
  },
  kid: {
    tasks: 'own',
    projects: 'none',
    trips: 'all',
    purchases: 'none',
    autos: 'none',
    shared_contacts: 'none',
    private_contacts: 'none',
    documents: 'none',
    family: 'none',
    health: 'none',
    agent: 'none',
    settings: 'none',
  },
};

export const PRIORITIES = ['high', 'medium', 'low'] as const;
export const ID_TYPES = {
  passport: 'Passport',
  global_entry: 'Global Entry',
  drivers_license: "Driver's license",
  social_security: 'Social Security',
  state_id: 'State ID',
  other: 'Other ID',
} as const;
export type IdType = keyof typeof ID_TYPES;
export const DEFAULT_CATEGORIES = ['Household', 'Work', 'Trips', 'Errands', 'School', 'Health'] as const;
/** What a purchase category holds: a property has an address and closing papers, where an item has a serial number and a receipt. */
export const PURCHASE_KINDS = ['item', 'property'] as const;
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
/** The purchase categories a new household starts with. */
export const DEFAULT_PURCHASE_CATEGORIES = [
  ['Homes', 'house', 'property'],
  ['Vehicles', 'car', 'item'],
  ['Appliances', 'refrigerator', 'item'],
  ['Electronics', 'laptop', 'item'],
  ['Furniture', 'sofa', 'item'],
  ['Tools', 'wrench', 'item'],
  ['Outdoor', 'trees', 'item'],
] as const satisfies readonly (readonly [string, PurchaseIcon, (typeof PURCHASE_KINDS)[number]])[];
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
  agentsAskBeforeSharing: boolean;
  agentsMayCreateCategories: boolean;
  categoryEditors: 'owner' | 'adults' | 'teens';
}
export const DEFAULT_SETTINGS: HouseholdSettings = {
  agentsAskBeforeDelete: true,
  agentsAskBeforeSharing: true,
  agentsMayCreateCategories: false,
  categoryEditors: 'adults',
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
