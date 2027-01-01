import type { ActionInput, ActionOutput } from '@lp/server/api';
import { call, type OwnerRef } from './api.ts';
import { siteOf } from './autos.ts';
import { fullDate, moment, plural } from './format.ts';

// What a picker lists, whatever kind of thing it is. picker.tsx shows it.

export interface Choice {
  id: string;
  name: string;
  /** A second line, which tells two of the same name apart. */
  meta?: string | undefined;
  /** The heading it goes under. */
  group?: string | undefined;
}
/** Looks choices up on the server, for a list too long to have here. */
export interface Finder {
  /** Tells its answers from those of other finders. */
  key: readonly unknown[];
  find: (search: string, page: number) => Promise<{ choices: Choice[]; more: boolean }>;
  /** Changes what was found, or leaves it out. Its answers are shared between fields, so this is no part of `find`. */
  as?: ((c: Choice) => Choice | null) | undefined;
}
/** The start of the id of something typed that isn't in the list, to be added. The rest of it is its name. */
export const NEW = 'new:';
/** From this many on, a list is searched rather than scrolled. */
export const LONG = 13;
export const toChoices = (options: readonly (readonly [string, string])[]): Choice[] =>
  options.map(([id, name]) => ({ id, name }));

// Accents don't matter among the choices already here. The server's searches do mind them.
const plain = (s: string): string =>
  s
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase();
/** Whether each word typed is somewhere in the choice, in any order. */
export function matches(search: string, c: Choice): boolean {
  const all = plain(`${c.name} ${c.meta ?? ''}`);
  return plain(search)
    .split(/\s+/)
    .every((word) => all.includes(word));
}
/** The choices under their headings, each heading once, in the order they first come. */
export function grouped(choices: Choice[]): [string, Choice[]][] {
  const groups = new Map<string, Choice[]>();
  for (const c of choices) {
    const g = groups.get(c.group ?? '');
    if (g) g.push(c);
    else groups.set(c.group ?? '', [c]);
  }
  return [...groups];
}

const PAGE = 50;
type ContactLine = ActionOutput<'contacts.list'>['contacts'][number];
export const contactChoice = (c: ContactLine): Choice => ({
  id: c.id,
  name: c.displayName,
  // Two entries for one person are told apart by these.
  meta: [c.jobTitle, c.employer, c.phone ?? c.email, c.city].filter(Boolean).join(' · '),
});
/** Every contact the person can see, found the way the Contacts page finds them. */
export const findContacts = (
  input: Pick<ActionInput<'contacts.list'>, 'view' | 'kind'> = {},
  as?: Finder['as'],
): Finder => ({
  key: ['contacts', input],
  as,
  find: async (search, page) => {
    const { contacts } = await call(
      'contacts.list',
      { ...input, ...(search && { search }), limit: PAGE, offset: page * PAGE },
      true,
    );
    return { choices: contacts.map(contactChoice), more: contacts.length === PAGE };
  },
});
export const findPurchases: Finder = {
  key: ['purchases'],
  find: async (search, page) => {
    const { purchases } = await call(
      'purchases.list',
      { ...(search && { search }), limit: PAGE, offset: page * PAGE },
      true,
    );
    return {
      choices: purchases.map((p) => ({
        id: p.id,
        name: p.item,
        meta: [p.store, fullDate(p.purchasedOn)].filter(Boolean).join(' · '),
      })),
      more: purchases.length === PAGE,
    };
  },
};
/** Every open task the person can see. */
export const findTasks: Finder = {
  key: ['tasks'],
  find: async (search, page) => {
    const { tasks } = await call(
      'tasks.list',
      { view: 'everyone', sort: 'due', ...(search && { search }), limit: PAGE, offset: page * PAGE },
      true,
    );
    return {
      choices: tasks.map((t) => ({
        id: t.id,
        name: t.title,
        meta: [t.categoryName, t.dueOn && `due ${fullDate(t.dueOn)}`].filter(Boolean).join(' · '),
      })),
      more: tasks.length === PAGE,
    };
  },
};
const asFile = (f: { id: string; name: string; createdAt: string }): Choice => ({
  id: f.id,
  name: f.name,
  meta: `Added ${moment(f.createdAt)}`,
});
/** Files in Documents, newest first. */
export const findFiles: Finder = {
  key: ['files'],
  find: async (search, page) => {
    const { files } = await call('documents.search', { search, limit: PAGE, offset: page * PAGE }, true);
    return {
      choices: files.map(asFile),
      more: files.length === PAGE,
    };
  },
};
/** The ones that can still be shown on an item too. */
export const filesToLink = (of: OwnerRef): Finder => ({
  key: ['files', of.type, of.id],
  find: async (search, page) => {
    const { files } = await call('documents.search', { search, notOn: of, limit: PAGE, offset: page * PAGE }, true);
    return { choices: files.map(asFile), more: files.length === PAGE };
  },
});
/** Saved links, newest first, that aren't on this already. */
export const linksToPutOn = (of: NonNullable<ActionInput<'links.list'>['notOn']>): Finder => ({
  key: ['links', of.type, of.id],
  find: async (search, page) => {
    const { links } = await call(
      'links.list',
      { ...(search && { search }), notOn: of, limit: PAGE, offset: page * PAGE },
      true,
    );
    return {
      choices: links.map((l) => ({
        id: l.id,
        name: l.title || siteOf(l.url),
        meta: `${siteOf(l.url)} · on ${l.on.length > 1 ? plural(l.on.length, 'thing') : l.on[0]?.name}`,
      })),
      more: links.length === PAGE,
    };
  },
});
/** Several finders as one, each under its own heading. A choice's id is its key, a colon, and its own id. */
export const findEach = (from: Record<string, readonly [heading: string, Finder]>): Finder => ({
  key: ['each', ...Object.entries(from).map(([k, [, f]]) => [k, f.key])],
  find: async (search, page) => {
    const found = await Promise.all(
      Object.entries(from).map(async ([k, [group, f]]) => {
        const { choices, more } = await f.find(search, page);
        return { more, choices: choices.map((c) => ({ ...c, id: `${k}:${c.id}`, group })) };
      }),
    );
    return { choices: found.flatMap((f) => f.choices), more: found.some((f) => f.more) };
  },
});
