import { addDays, addMonths, daysBetween, toUtc } from '@lp/shared';
import { sql } from 'kysely';
import { z } from 'zod';
import { action, date, like, text } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { invalid } from '../core/errors.ts';
import { db, today } from '../db/db.ts';
import { turnsOf } from '../services/autos.ts';
import { isHome } from '../services/house.ts';
import { tasksOnHold } from '../services/planning.ts';
import { listIds } from './library.ts';
import { trips } from './plans.ts';
import { upcomingDates } from './contacts.ts';
import { listTasks } from './tasks.ts';

export const CALENDAR_KINDS = ['task', 'trip', 'date', 'expiry', 'project', 'health'] as const;
export interface CalendarItem {
  on: string;
  kind: (typeof CALENDAR_KINDS)[number];
  title: string;
  done: boolean;
  type: 'task' | 'trip' | 'contact' | 'person' | 'purchase' | 'document' | 'project' | 'visit';
  id: string;
  time: string | null;
  until: string | null;
  /** Whose it is: a task's assignee, or the person an ID or a visit belongs to. */
  memberId: string | null;
}
/**
 * A task `t` by its name, and the car it is for when it is routine maintenance: two cars each want their oil changed. So do
 * two houses their gutters cleaned, where there are two.
 */
const taskName = sql`t.title || coalesce((select ' · ' || a.name from routines r join autos a on a.id = r.auto_id where r.id = t.routine_id),
  (select ' · ' || h.item from routines r join purchases h on h.id = r.purchase_id where r.id = t.routine_id and (select count(distinct purchase_id) from routines) > 1), '')`;
/** Every dated thing in the app, in one query. Row-level security leaves out what this person may not see. */
export async function calendarItems(
  from: string,
  to: string,
  kinds: readonly string[] = CALENDAR_KINDS,
): Promise<CalendarItem[]> {
  // What is on hold waits: its open tasks, and its own target, aren't coming up.
  const held = await tasksOnHold();
  const { rows } = await sql<CalendarItem>`
    with range as (select ${from}::date as a, ${to}::date as b)
    select * from (
      select t.due_on as "on", 'task' as kind, ${taskName} as title, t.completed_at is not null as done, 'task' as type, t.id, null::time as time, null::date as until, t.assignee_id as member_id from tasks t, range where t.deleted_at is null and t.due_on between a and b and t.id <> all(${held}::uuid[])
      union all select greatest(t.start_date, a), 'trip', t.name, false, 'trip', t.id, null, coalesce(t.end_date, t.start_date), null from trips t, range where t.deleted_at is null and t.start_date <= b and coalesce(t.end_date, t.start_date) >= a
      union all select i.day, 'trip', i.title, false, 'trip', i.trip_id, i.starts_at, null, null from itinerary_items i join trips t on t.id = i.trip_id, range where t.deleted_at is null and i.day between a and b
      union all select d.on_day, 'date', d.title, false, 'contact', d.contact_id, null, null, null from (
          select make_date(y::int, d.month, least(d.day, extract(day from (make_date(y::int, d.month, 1) + interval '1 month - 1 day'))::int)) as on_day, d.contact_id,
            c.display_name || ' · ' || coalesce(nullif(d.label, ''), replace(d.kind, '-', ' ')) as title
          from contact_dates d join contacts c on c.id = d.contact_id, range, generate_series(extract(year from a), extract(year from b)) y where c.deleted_at is null and c.status = 'active' and d.notify) d, range where d.on_day between a and b
      union all select i.expires_on, 'expiry', m.name || ' · ' || replace(i.type, '_', ' ') || ' expires', false, 'person', i.member_id, null, null, i.member_id from identity_documents i join members m on m.id = i.member_id, range where i.deleted_at is null and i.expires_on between a and b
      union all select w.covered_until, 'expiry', p.item || ' · ' || w.name || ' ends', false, 'purchase', p.id, null, null, null from warranties w join purchases p on p.id = w.purchase_id, range where p.deleted_at is null and w.covered_until between a and b
      union all select d.expires_on, 'expiry', d.name || ' expires', false, 'document', d.id, null, null, null from documents d, range where d.deleted_at is null and d.identity_document_id is null and d.expires_on between a and b
      union all select v.visit_on, 'health', m.name || ' · ' || replace(v.kind, '_', ' ') || coalesce(' with ' || p.name, ''), v.status = 'done', 'visit', v.id, v.visit_time, null, v.member_id from health_visits v join members m on m.id = v.member_id left join health_providers p on p.id = v.provider_id, range where v.deleted_at is null and v.status in ('planned', 'done') and v.visit_on between a and b
      union all select p.target_date, 'project', p.name || ' · target', p.status = 'done', 'project', p.id, null, null, null from projects p, range where p.deleted_at is null and p.status <> 'on_hold' and p.target_date between a and b
    ) items where kind = any(${kinds}::text[]) order by 1, 7 nulls first, 3`.execute(db());
  return rows;
}

type Upcoming = Awaited<ReturnType<typeof upcomingDates>>;
/** The day-of cards, from the year's upcoming dates (upcomingDates(366)). */
async function birthdayCards(ctx: Ctx, year: Upcoming) {
  const now = await today(),
    yesterday = addDays(now, -1);
  const soon = year.filter((d) => d.daysUntil <= 0 && d.dayOfNudge);
  // A day's date that came yesterday next falls a year, less a day, from now.
  const missed = year.filter(
    (d) => d.dayOfNudge && d.month === Number(yesterday.slice(5, 7)) && d.day === Number(yesterday.slice(8)),
  );
  const cards = [
    ...soon.map((d) => ({ ...d, belated: false, year: Number(now.slice(0, 4)) })),
    ...missed.map((d) => ({ ...d, belated: true, year: Number(yesterday.slice(0, 4)) })),
  ];
  if (!cards.length) return [];
  const wished = await db()
    .selectFrom('dateWishes')
    .select(['contactDateId', 'year'])
    .where(
      'contactDateId',
      'in',
      cards.map((c) => c.id),
    )
    .execute();
  const details = await db()
    .selectFrom('contactDirectory')
    .select(['id', 'phone'])
    .where(
      'id',
      'in',
      cards.map((c) => c.contactId),
    )
    .execute();
  const drafts = await db()
    .selectFrom('contactDates')
    .select(['id', 'draftMessage', 'draftYear', 'draftBy'])
    .where(
      'id',
      'in',
      cards.map((c) => c.id),
    )
    .execute();
  return cards
    .filter((c) => !wished.some((w) => w.contactDateId === c.id && w.year === c.year))
    .map((c) => {
      const draft = drafts.find((d) => d.id === c.id && d.draftYear === c.year),
        first = c.contactName.split(' ')[0];
      const occasion = c.kind === 'birthday' ? 'birthday' : c.kind === 'anniversary' ? 'anniversary' : c.label;
      return {
        id: c.id,
        visibility: c.visibility,
        mayMark:
          c.visibility === 'everyone' ? ctx.access.shared_contacts === 'all' : ctx.access.private_contacts === 'own',
        contactId: c.contactId,
        name: c.contactName,
        kind: c.kind,
        label: c.label,
        hasPhoto: c.hasPhoto,
        belated: c.belated,
        year: c.year,
        age: c.turning === null ? null : c.year - Number(c.on.slice(0, 4)) + c.turning,
        phone: details.find((d) => d.id === c.contactId)?.phone ?? null,
        draftBy: draft?.draftBy ?? null,
        message:
          draft?.draftMessage ??
          (c.belated
            ? `Happy belated ${occasion}, ${first}. I hope it was a good one.`
            : `Happy ${occasion}, ${first}. I hope today is a good one.`),
      };
    });
}
async function needsAttention(ctx: Ctx) {
  const now = await today();
  const ids =
    ctx.access.family === 'none'
      ? []
      : (await listIds(ctx))
          .filter(
            (i) =>
              'expiresOn' in i &&
              i.expiresOn &&
              addMonths(i.expiresOn as string, -(('remindMonthsBefore' in i ? i.remindMonthsBefore : null) ?? 2)) <=
                now,
          )
          .map((i) => ({
            type: 'person' as const,
            id: i.memberId,
            title: `${i.holder}’s ${i.label.toLowerCase()}`,
            on: (i as { expiresOn: string }).expiresOn,
            daysLeft: daysBetween(now, (i as { expiresOn: string }).expiresOn),
          }));
  const warranties = await db()
    .selectFrom('warranties as w')
    .innerJoin('purchases as p', 'p.id', 'w.purchaseId')
    .select(['p.id', 'p.item', 'w.name', 'w.coveredUntil'])
    .where('p.deletedAt', 'is', null)
    .where('w.coveredUntil', '>=', now)
    .where('w.coveredUntil', '<=', addDays(now, 90))
    .execute();
  const papers = await db()
    .selectFrom('documents')
    .select(['id', 'name', 'expiresOn'])
    .where('deletedAt', 'is', null)
    .where('identityDocumentId', 'is', null)
    .where('expiresOn', '>=', addDays(now, -30))
    .where('expiresOn', '<=', addDays(now, 60))
    .execute();
  return [
    ...ids,
    ...warranties.map((w) => ({
      type: 'purchase' as const,
      id: w.id,
      title: `${w.item}: ${w.name}`,
      on: w.coveredUntil as unknown as string,
      daysLeft: daysBetween(now, w.coveredUntil as unknown as string),
    })),
    ...papers.map((d) => ({
      type: 'document' as const,
      id: d.id,
      title: d.name,
      on: d.expiresOn as unknown as string,
      daysLeft: daysBetween(now, d.expiresOn as unknown as string),
    })),
  ]
    .sort((a, b) => a.on.localeCompare(b.on))
    .slice(0, 8);
}

export const overview = {
  'home.get': action({
    summary: 'What matters today and this week',
    area: null,
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({}),
    run: async (ctx) => {
      const now = await today();
      const week =
        ctx.access.tasks === 'none'
          ? { tasks: [], total: 0 }
          : await listTasks(ctx, { view: 'mine', sort: 'rank', limit: 5, offset: 0 });
      const weekItems = await calendarItems(now, addDays(now, 6));
      const trip =
        ctx.access.trips === 'none'
          ? null
          : ((await trips['trips.list'].run(ctx, {})).find((t) => t.status === 'upcoming') ?? null);
      const recent = await sql<{
        type: 'purchase' | 'document' | 'contact' | 'project' | 'trip';
        id: string;
        title: string;
        createdAt: Date;
      }>`select * from (
        (select 'purchase' as type, id, item as title, created_at from purchases where deleted_at is null order by created_at desc limit 5) union all
        (select 'document', id, name, created_at from documents where deleted_at is null and identity_document_id is null order by created_at desc limit 5) union all
        (select 'contact', id, display_name, created_at from contacts where deleted_at is null and status = 'active' order by created_at desc limit 5) union all
        (select 'project', id, name, created_at from projects where deleted_at is null order by created_at desc limit 5) union all
        (select 'trip', id, name, created_at from trips where deleted_at is null order by created_at desc limit 5)) r order by created_at desc limit 5`.execute(
        db(),
      );
      const year = await upcomingDates(366);
      return {
        today: now,
        name: ctx.memberName,
        thisWeek: weekItems.length,
        birthdays: await birthdayCards(ctx, year),
        nextTrip: trip,
        tasks: week.tasks,
        openTasks: week.total,
        dates: year.slice(0, 3),
        needsAttention: await needsAttention(ctx),
        recent: recent.rows,
      };
    },
  }),
  'calendar.list': action({
    summary:
      'Every dated thing in a range: tasks, trips, important dates, expirations, project targets and health visits',
    area: null,
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ from: date, to: date, kinds: z.array(z.enum(CALENDAR_KINDS)).optional() }),
    run: async (_ctx, i) => {
      if (toUtc(i.to) < toUtc(i.from) || daysBetween(i.from, i.to) > 400)
        throw invalid('Choose a range of up to 400 days.');
      return { today: await today(), items: await calendarItems(i.from, i.to, i.kinds) };
    },
  }),
  'search.all': action({
    summary:
      'Search everything: tasks, projects, trips, purchases, cars, houses and their rooms, contacts, documents and folders',
    area: null,
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ search: text(200).min(1) }),
    run: async (_ctx, i) => {
      const q = like(i.search.trim()),
        turns = await turnsOf();
      const { rows } = await sql<{
        type: 'task' | 'project' | 'trip' | 'purchase' | 'auto' | 'house' | 'room' | 'contact' | 'document' | 'folder';
        id: string;
        /** The house, of a room. */
        homeId: string | null;
        title: string;
        detail: string;
      }>`
        (select 'task' as type, t.id, null::uuid as home_id, ${taskName} as title, case when t.completed_at is null then '' else 'Done' end as detail from tasks t where t.deleted_at is null and (t.title ilike ${q} or t.notes ilike ${q}) order by t.completed_at nulls first, t.rank limit 10) union all
        (select 'project', id, null, name, '' from projects where deleted_at is null and (name ilike ${q} or notes ilike ${q}) limit 10) union all
        (select 'trip', id, null, name, destination from trips where deleted_at is null and (name ilike ${q} or destination ilike ${q}) limit 10) union all
        (select 'purchase', id, null, item, store from purchases where deleted_at is null and (item ilike ${q} or store ilike ${q} or serial ilike ${q} or model ilike ${q}) limit 10) union all
        (select 'auto', a.id, null, a.name, a.description from autos a where a.deleted_at is null and (a.name ilike ${q} or a.description ilike ${q} or exists (select 1 from routines r where r.auto_id = a.id and r.steps ilike ${q} and exists (select 1 from tasks t where t.routine_id = r.id and t.id = any(${turns}::uuid[])))
          or exists (select 1 from parts p where p.owner_id = a.id and (p.name ilike ${q} or p.part_no ilike ${q})) or exists (select 1 from spec_lines l where l.owner_id = a.id and (l.name ilike ${q} or l.value ilike ${q}))) limit 10) union all
        (select case when ${isHome} then 'house' else 'purchase' end, p.id, null, p.item, p.location from purchases p where p.deleted_at is null and not (p.item ilike ${q} or p.store ilike ${q} or p.serial ilike ${q} or p.model ilike ${q})
          and (p.location ilike ${q} and ${isHome} or p.id in (select r.purchase_id from routines r join tasks t on t.routine_id = r.id where r.purchase_id is not null and r.steps ilike ${q} and t.id = any(${turns}::uuid[])
            union all select x.owner_id from parts x where x.name ilike ${q} or x.part_no ilike ${q} union all select l.owner_id from spec_lines l where l.name ilike ${q} or l.value ilike ${q})) limit 10) union all
        (select 'room', r.id, h.id, r.name, h.item from rooms r join purchases h on h.id = r.home_id where h.deleted_at is null and (r.name ilike ${q} or r.notes ilike ${q}
          or exists (select 1 from paints p where p.room_id = r.id and (p.brand ilike ${q} or p.color ilike ${q} or p.code ilike ${q}))) limit 10) union all
        (select 'contact', c.id, null, c.display_name, coalesce(c.nickname, '') from contacts c where c.deleted_at is null and c.status <> 'merged' and (c.display_name ilike ${q} or c.nickname ilike ${q} or c.notes ilike ${q} or exists (select 1 from contact_methods m where m.contact_id = c.id and m.value ilike ${q})) limit 10) union all
        (select 'document', id, null, name, kind from documents where deleted_at is null and identity_document_id is null and name ilike ${q} limit 10) union all
        (select 'folder', id, null, name, '' from folders where deleted_at is null and root is null and name ilike ${q} limit 10)`.execute(
        db(),
      );
      return rows;
    },
  }),
};
