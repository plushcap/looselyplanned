import { describe, expect, it } from 'vitest';
import { DEFAULT_CONTACT_TAGS, DEFAULT_RELATIONSHIP_TYPES, MENU, menuOrder } from './model.ts';

describe('the address book a household starts with', () => {
  it('has relationship types whose inverses exist and point back', () => {
    const byKey = new Map(DEFAULT_RELATIONSHIP_TYPES.map((t) => [t[0], t]));
    expect(byKey.size).toBe(DEFAULT_RELATIONSHIP_TYPES.length);
    for (const [key, , inverse] of DEFAULT_RELATIONSHIP_TYPES) expect(byKey.get(inverse)?.[2]).toBe(key);
  });
  it('has tags with keys a contact can hold', () => {
    const keys = DEFAULT_CONTACT_TAGS.map(([key]) => key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const key of keys) expect(key).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
  });
});

describe('the order of the menu', () => {
  it('is the usual one until a person changes it', () => {
    expect(menuOrder([])).toEqual(MENU);
  });
  it('is the one a person saved', () => {
    const mine = [...MENU].reverse();
    expect(menuOrder(mine)).toEqual(mine);
  });
  it('puts pages added since after the ones they follow in the usual order', () => {
    // Saved before Trips, Purchases and Autos existed, with Projects moved to the top.
    const saved = ['projects', 'home', 'calendar', 'tasks', 'contacts', 'documents', 'family', 'health', 'settings'];
    expect(menuOrder(saved)).toEqual([
      'projects',
      'trips',
      'purchases',
      'autos',
      'home',
      'calendar',
      'tasks',
      'contacts',
      'documents',
      'family',
      'health',
      'settings',
    ]);
    expect(menuOrder(MENU.filter((p) => p !== 'home'))).toEqual(MENU);
  });
  it('leaves out a page that no longer exists, and a page named twice', () => {
    expect(menuOrder(['gone', 'health', 'health', ...MENU])).toEqual(['health', ...MENU.filter((p) => p !== 'health')]);
  });
});
