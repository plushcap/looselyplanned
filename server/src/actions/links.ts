import { z } from 'zod';
import { action, drops, given, id, page, some, text } from '../core/action.ts';
import { notFound } from '../core/errors.ts';
import {
  addLink,
  mineOf,
  changeLink,
  getLink,
  linkFields,
  linkIsOn,
  linkPlace,
  mayAdd,
  mayLink,
  onOneThing,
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
      await mayAdd(i.on, i);
      return null;
    },
    run: async (ctx, { on, ...l }) => {
      await mayLink(ctx, on);
      await mayAdd(on, l);
      return addLink(on, l);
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
      await mayAdd(i.on, await getLink(i.id), i.id);
      return null;
    },
    run: async (ctx, i) => {
      await mayLink(ctx, i.on);
      await mayAdd(i.on, await getLink(i.id), i.id);
      await putOn(i.id, i.on);
    },
  }),
  'links.update': action({
    summary:
      'Change a link’s title or address, on everything it is on that you may change. If it is on something else too, it stays as it was there, and this one gets a new id',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, ...some(linkFields) }),
    consent: async (ctx, i) => {
      const mine = await mineOf(i.id),
        was = await getLink(i.id),
        where = mine.length > 1 ? ` on ${mine.length} things` : '';
      // The page it led to is gone from here as if it was deleted.
      if (i.url !== undefined && i.url !== was.url)
        return drops(`Replaces the page this link opens${where}.`, [was.url], mine);
      // Asked about whatever it says: where else it changes is said too.
      return where && ctx.access.agent === 'asks' ? drops(`Changes this link${where}.`, [], mine) : null;
    },
    run: (_ctx, { id: linkId, ...set }) => changeLink(linkId, given(set)),
  }),
  'links.take_off': action({
    summary: 'Take a link off something. It stays on whatever else it is on, and is deleted if that is nothing',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, from: linkPlace }),
    consent: async (ctx, i) => {
      await mayLink(ctx, i.from);
      const last = await onOneThing(i.id);
      if (!(await linkIsOn(i.id)).some((x) => x.id === i.from.id)) throw notFound('link');
      return last ? drops('This link is on nothing else, so it is deleted.', [i.id]) : null;
    },
    run: async (ctx, i) => {
      await mayLink(ctx, i.from);
      await takeOff(i.id, i.from);
    },
  }),
};
