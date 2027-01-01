import { z } from 'zod';
import { action, drops, id, page, text } from '../core/action.ts';
import { conflict, notFound } from '../core/errors.ts';
import {
  addLink,
  mineOf,
  changeLink,
  getLink,
  linkFields,
  linkPlace,
  mayLink,
  putOn,
  savedLinks,
  takeOff,
} from '../services/web-links.ts';

// Videos and pages, each kept once however many things it is on. No area of their own: what one is on decides who sees
// it and who may change it, in the policies.
export const links = {
  'links.list': action({
    summary:
      'Saved videos and pages, newest first, and the projects, trips, purchases, cars and maintenance each is on',
    area: null,
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({
      search: text(200).optional(),
      notOn: linkPlace.optional().describe('Leave out those already on this.'),
      ...page,
    }),
    run: async (_ctx, i) => ({ links: await savedLinks(i) }),
  }),
  'links.add': action({
    summary: 'Save a video or a page on a project, trip, purchase, house, car or piece of routine maintenance',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ on: linkPlace, url: linkFields.url, title: linkFields.title.default('') }),
    consent: async (ctx, i) => {
      await mayLink(ctx, i.on);
      return null;
    },
    run: async (ctx, { on, ...l }) => {
      await mayLink(ctx, on);
      const { id: linkId, added } = await addLink(on, l);
      if (!added) throw conflict('That link is already here.');
      return { id: linkId };
    },
  }),
  'links.put_on': action({
    summary: 'Show a saved link on something else as well. It stays the same link: changing it changes it on both',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, on: linkPlace }),
    consent: async (ctx, i) => {
      await mayLink(ctx, i.on);
      await getLink(i.id);
      return null;
    },
    run: async (ctx, i) => {
      await mayLink(ctx, i.on);
      await putOn(i.id, i.on);
    },
  }),
  'links.update': action({
    summary:
      'Change a link’s title or address, on everything it is on that you may change. If it is on something else too, it stays as it was there, and this one gets a new id',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, ...z.strictObject(linkFields).partial().shape }),
    consent: async (_ctx, i) => {
      const was = await getLink(i.id);
      await mineOf(i.id);
      // The page it led to is gone from here as if it was deleted.
      return i.url === undefined || i.url === was.url ? null : drops('Replaces the page this link opens.', [was.url]);
    },
    run: (_ctx, { id: linkId, title, url }) =>
      changeLink(linkId, { ...(title !== undefined && { title }), ...(url !== undefined && { url }) }),
  }),
  'links.take_off': action({
    summary: 'Take a link off something. It stays on whatever else it is on, and is deleted if that is nothing',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, from: linkPlace }),
    consent: async (ctx, i) => {
      await mayLink(ctx, i.from);
      const { on } = await getLink(i.id);
      if (!on.some((x) => x.id === i.from.id)) throw notFound('link');
      return on.length > 1 ? null : drops('This link shows on nothing else, so it is deleted.', [i.id]);
    },
    run: async (ctx, i) => {
      await mayLink(ctx, i.from);
      await takeOff(i.id, i.from);
    },
  }),
};
