import { describe, expect, it } from 'vitest';
import { findEach, grouped, matches, type Finder } from './choices.ts';

describe('choices', () => {
  it('finds each word typed anywhere in a choice, whatever its case or accents', () => {
    const jose = { id: '1', name: 'José Álvarez', meta: 'Electrician · Dover' };
    expect(matches('', jose)).toBe(true);
    expect(matches('alvarez jose', jose)).toBe(true);
    expect(matches('jose dover', jose)).toBe(true);
    expect(matches('jose plumber', jose)).toBe(false);
  });
  it('puts later pages under the headings already there', () => {
    const c = (id: string, group?: string) => ({ id, name: id, group });
    expect(
      grouped([c('a', 'One'), c('b', 'Two'), c('c', 'One'), c('d')]).map(([g, l]) => [g, l.map((x) => x.id)]),
    ).toEqual([
      ['One', ['a', 'c']],
      ['Two', ['b']],
      ['', ['d']],
    ]);
  });
  it('asks each finder, and says there is more while any has more', async () => {
    const finder = (id: string, more: boolean): Finder => ({
      key: [id],
      find: async (search, page) => ({ choices: [{ id, name: `${search} ${page}` }], more }),
    });
    const both = findEach({ purchase: ['Purchases', finder('p', false)], contact: ['Contacts', finder('c', true)] });
    expect(both.key).toEqual(['each', ['purchase', ['p']], ['contact', ['c']]]);
    expect(await both.find('x', 2)).toEqual({
      choices: [
        { id: 'purchase:p', name: 'x 2', group: 'Purchases' },
        { id: 'contact:c', name: 'x 2', group: 'Contacts' },
      ],
      more: true,
    });
  });
});
