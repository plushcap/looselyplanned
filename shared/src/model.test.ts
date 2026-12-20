import { describe, expect, it } from 'vitest';
import { DEFAULT_CONTACT_TAGS, DEFAULT_RELATIONSHIP_TYPES } from './model.ts';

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
