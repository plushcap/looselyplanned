import { describeRepeat, type RepeatRule } from '@lp/shared';
import { sql } from 'kysely';
import { MCP_BLOCKED_KEYS, openGoes, openRequest } from '../core/action.ts';
import { notFound } from '../core/errors.ts';
import { db, elevate } from '../db/db.ts';
import { isPrivateFolder, lockFolders } from './folders.ts';
import { hiddenTasks, lockRoutineCategories } from './planning.ts';

const of = (table: string, name: string, key: string): string => `(select ${name} from ${table} where id = x.${key})`;
const whose = of('members', 'name', 'member_id');
/** Every kind of thing an agent can point at: its table, what it is called, and what tells one from another. */
export const NAMED: Record<string, [kind: string, ...name: string[]]> = {
  members: ['person', 'x.name'],
  tasks: ['task', 'x.title'],
  task_categories: ['category', 'x.name'],
  projects: ['project', 'x.name'],
  milestones: ['milestone', 'x.name', of('projects', 'name', 'project_id')],
  work_items: ['work item', 'x.title'],
  budget_lines: ['budget line', 'x.name', of('projects', 'name', 'project_id'), of('trips', 'name', 'trip_id')],
  trips: ['trip', 'x.name'],
  itinerary_items: ['itinerary item', 'x.title', 'x.day', of('trips', 'name', 'trip_id')],
  packing_items: ['packing item', 'x.name', of('trips', 'name', 'trip_id')],
  purchases: ['purchase', 'x.item'],
  purchase_categories: ['purchase category', 'x.name'],
  warranties: ['warranty', 'x.name', of('purchases', 'item', 'purchase_id')],
  rooms: ['room', 'x.name', of('purchases', 'item', 'home_id')],
  paints: ['paint', 'x.brand', 'x.color', 'x.place', of('rooms', 'name', 'room_id')],
  autos: ['car', 'x.name'],
  auto_readings: ['mileage', 'x.miles', 'x.read_on', of('autos', 'name', 'auto_id')],
  auto_services: ['work on a car', 'x.done_on', 'x.other', of('autos', 'name', 'auto_id')],
  routines: [
    'routine maintenance',
    '(select title from tasks where routine_id = x.id and deleted_at is null order by completed_at desc nulls first, id desc limit 1)',
    of('autos', 'name', 'auto_id'),
    of('purchases', 'item', 'purchase_id'),
  ],
  parts: ['part', 'x.name', of('part_kinds', 'name', 'kind_id')],
  part_kinds: ['kind of part', 'x.name'],
  spec_cards: ['card of sizes', 'x.name'],
  spec_lines: ['size', 'x.name', 'x.value'],
  contacts: ['contact', 'x.display_name'],
  contact_households: ['household', 'x.name'],
  contact_relationship_types: ['kind of relationship', 'x.label'],
  contact_methods: ['way to reach', 'x.kind', 'x.value', of('contacts', 'display_name', 'contact_id')],
  contact_addresses: [
    'address',
    'x.formatted',
    of('contacts', 'display_name', 'contact_id'),
    of('contact_households', 'name', 'contact_household_id'),
  ],
  contact_employment: [
    'job',
    'x.job_title',
    of('contacts', 'display_name', 'organization_id'),
    of('contacts', 'display_name', 'contact_id'),
  ],
  contact_notes: ['note', 'x.noted_on', of('contacts', 'display_name', 'contact_id'), 'x.body'],
  contact_documents: [
    'attached file',
    'x.title',
    of('documents', 'name', 'document_id'),
    'x.source_url',
    of('contacts', 'display_name', 'contact_id'),
  ],
  contact_relationships: [
    'relationship',
    of('contacts', 'display_name', 'from_contact_id'),
    of('contact_relationship_types', 'label', 'type_id'),
    of('contacts', 'display_name', 'to_contact_id'),
  ],
  contact_dates: [
    'date',
    `coalesce(nullif(x.label, ''), x.kind)`,
    `x.month || '/' || x.day`,
    of('contacts', 'display_name', 'contact_id'),
  ],
  web_links: ['link', 'x.title', 'x.url'],
  documents: ['file', 'x.name'],
  folders: ['folder', 'x.name'],
  identity_documents: ['ID', `replace(x.type, '_', ' ')`, whose],
  health_tests: ['lab draw', 'x.name', 'x.collected_on', whose],
  health_results: ['result', of('health_biomarkers', 'name', 'biomarker_id'), whose],
  health_biomarkers: ['biomarker', 'x.name'],
  health_biomarker_targets: ['optimal range', of('health_biomarkers', 'name', 'biomarker_id'), whose],
  health_providers: ['doctor', 'x.name'],
  health_care_team: ['doctor of the care team', of('health_providers', 'name', 'provider_id'), whose],
  health_medications: ['medication', 'x.name'],
  health_medication_ingredients: ['ingredient', 'x.name', of('health_medications', 'name', 'medication_id')],
  health_medication_courses: [
    'course of medication',
    of('health_medications', 'name', 'medication_id'),
    'x.started_on',
    whose,
  ],
  health_vision_prescriptions: ['eye prescription', 'x.eye', 'x.examined_on', whose],
  health_conditions: ['condition', 'x.name', whose],
  health_notes: ['health note', 'x.title', 'x.noted_on', whose, 'x.body'],
  health_documents: ['health file', 'x.title', '(select name from documents where health_document_id = x.id)', whose],
  health_visits: ['visit', 'x.visit_on', 'x.reason', of('health_providers', 'name', 'provider_id'), whose],
  health_insurance: ['insurance card', 'x.insurer', 'x.kind', whose],
  journal_topics: ['journal topic', 'x.name'],
  journal_items: ['journal item', 'x.name'],
  journal_notes: ['journal note', 'x.entry_date', 'x.body'],
  notifications: ['notification', 'x.title'],
};
interface Name {
  kind: string;
  name: string;
}
const EVERY_NAME = Object.entries(NAMED)
  .map(
    ([table, [kind, ...parts]]) =>
      `select x.id, '${kind}' as kind, concat_ws(' · ', ${parts.map((p) => `nullif((${p})::text, '')`).join(', ')}) as name from ${table} x, asked where x.id = asked.id`,
  )
  .join(' union all ');
/** What each of these is called, of those the caller sees. */
async function namesOf(ids: string[]): Promise<Map<string, Name>> {
  if (!ids.length) return new Map();
  const { rows } = await sql<
    Name & { id: string }
  >`with asked as materialized (select unnest(${ids}::uuid[]) as id) ${sql.raw(EVERY_NAME)}`.execute(db());
  return new Map(rows.map(({ id, ...n }) => [id, n]));
}

/**
 * What a request is about has to be there, for the agent too: nobody is asked about nothing. Not what else it names: a job stays after its organization is deleted, and can still go.
 */
export async function assertNamed(input: Record<string, unknown>): Promise<void> {
  const ids = Object.values(subjectOf(input)) as string[];
  if (!ids.length) return;
  const { rows } = await sql<{
    id: string;
  }>`with asked as materialized (select unnest(${ids}::uuid[]) as id) ${sql.raw(EVERY_LIVE)}`.execute(db());
  const there = new Set(rows.map((r) => r.id));
  if (ids.some((id) => !there.has(id.toLowerCase()))) throw notFound('item');
}
/** What a call is about: its `id`, or what it names where it has none, such as the contact a note is for. */
const subjectOf = (input: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(input).filter(([k, v]) => ('id' in input ? k === 'id' : pointsAt(k)) && isId(v)));
/** Those of them that aren't deleted. */
const EVERY_LIVE = Object.keys(NAMED)
  .map((table) => `select x.id from ${table} x, asked where x.id = asked.id and to_jsonb(x)->>'deleted_at' is null`)
  .join(' union all ');
const EVERY_TABLE = Object.keys(NAMED)
  .map((table) => `select '${table}' as name from ${table} x, asked where x.id = asked.id`)
  .join(' union ');
/** What has a folder, or is in one. */
const KEEPS_FILES = ['folders', 'documents', 'autos', 'contacts', 'projects', 'purchases', 'trips'];
/** The car or the house that each of these belongs to: whatever changes one of them holds that first. */
const KEEPERS = [
  'select r.owner_id as id from routines r join tasks x on x.routine_id = r.id',
  ...['routines', 'parts', 'part_kinds', 'spec_cards', 'spec_lines'].map((t) => `select x.owner_id from ${t} x`),
  ...['auto_services', 'auto_readings'].map((t) => `select x.auto_id from ${t} x`),
  'select x.home_id from rooms x',
  'select r.home_id from rooms r join paints x on x.room_id = r.id',
]
  .map((q) => `${q} join asked on asked.id = x.id`)
  .join(' union ');
/**
 * Keep what a call names, and what would go with it, as it is until the transaction ends. Nothing is put in a category
 * it names, or in anything it names when it `deletes`. Held in the order the actions take: the folders, the routine
 * categories, the car or the house, then the rest. Someone's change can still wait for this while this waits for it: one of them is then
 * told to try again.
 */
export async function holdNamed(input: Record<string, unknown>, gone: string[] = [], deletes = false): Promise<void> {
  const ids = [...idsIn(input), ...gone.filter(isId)];
  if (!ids.length) return;
  await elevate('system', async () => {
    const { rows } = await sql<{
      name: string;
    }>`with asked as materialized (select unnest(${ids}::uuid[]) as id) ${sql.raw(EVERY_TABLE)} order by name`.execute(
      db(),
    );
    const tables = new Set(rows.map((r) => r.name));
    // Before the items, as whoever adds a file to one of them does.
    if (deletes || KEEPS_FILES.some((t) => tables.has(t))) await lockFolders();
    const keepers = (
      await sql<{
        id: string | null;
      }>`with asked as materialized (select unnest(${ids}::uuid[]) as id) ${sql.raw(KEEPERS)}`.execute(db())
    ).rows.flatMap((r) => r.id ?? []);
    if (keepers.length || ['autos', 'purchases', 'task_categories'].some((t) => tables.has(t)))
      await lockRoutineCategories();
    const hold = (name: string, those: string[], whole: boolean) =>
      sql`select from ${sql.table(name)} where id = any(${those}::uuid[]) order by id ${whole ? sql`for update` : sql`for no key update`}`.execute(
        db(),
      );
    for (const name of ['autos', 'purchases']) {
      if (tables.delete(name)) await hold(name, [...ids, ...keepers], deletes);
      else if (keepers.length) await hold(name, keepers, false);
    }
    for (const name of tables) await hold(name, ids, deletes || name === 'task_categories');
  });
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const isId = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);
/** Whether a field holds ids. In any other, one is only text: what it says decides nothing, and it is given no name. */
export const pointsAt = (key: string): boolean => /^(ids?|after|before|moveTo|specs|add|remove)$|[a-z]Ids?$/.test(key);
const idsIn = (v: unknown, key = ''): string[] =>
  isId(v)
    ? pointsAt(key)
      ? [v]
      : []
    : Array.isArray(v)
      ? v.flatMap((x) => idsIn(x, key))
      : v && typeof v === 'object'
        ? Object.entries(v).flatMap(([k, x]) => idsIn(x, k))
        : [];
/**
 * Whether a call involves something the adults don't all see, of what the caller does: the `item` it is about, or only
 * something `besides`, named in it or among what would go, while what it changes is shared.
 */
export async function namesPrivate(
  { id, ...rest }: Record<string, unknown>,
  gone: string[],
): Promise<'item' | 'besides' | null> {
  if (await anyPrivate(idsIn(id, 'id'))) return 'item';
  return (await anyPrivate([...idsIn(rest), ...gone.filter(isId)])) ? 'besides' : null;
}
async function anyPrivate(ids: string[]): Promise<boolean> {
  if (!ids.length) return false;
  const { rows } = await sql<{ yes: boolean; work: string | null; folder: string | null }>`
    with asked as materialized (select unnest(${ids}::uuid[]) as id)
    select x.visibility = 'only_me' as yes, null::uuid as work, null::uuid as folder from contacts x join asked using (id)
    union all select x.visibility = 'only_me', null, null from identity_documents x join asked using (id)
    union all select coalesce(h.visibility, x.visibility) = 'only_me', null, x.folder_id from documents x join asked using (id) left join health_documents h on h.id = x.health_document_id
    union all select x.visibility = 'owner', null, null from task_categories x join asked using (id)
    union all select false, x.task_id, null from work_items x join asked using (id)
    union all select false, null, x.id from folders x join asked using (id)`.execute(db());
  if (rows.some((r) => r.yes)) return true;
  if ((await hiddenTasks([...ids, ...rows.flatMap((r) => r.work ?? [])])).size) return true;
  for (const folder of new Set(rows.map((r) => r.folder))) if (await isPrivateFolder(folder)) return true;
  return false;
}
/** Text someone else wrote, on one line, with nothing in it that hides, covers or turns round what is beside it. */
const plain = (v: string, most: number): string => {
  const one = v
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}\u2800]+/gu, ' ')
    .replace(/[\p{Default_Ignorable_Code_Point}\u{1D159}\uFFF9-\uFFFB]+/gu, '')
    .replace(/(\p{M}{8})\p{M}+/gu, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  // Never half of a character at the end.
  return one.length > most
    ? `${one.slice(0, most).replace(/[\uD800-\uDBFF]$/, '')}… (${one.length.toLocaleString('en-US')} characters in all)`
    : one;
};
const SEES: Record<string, string> = {
  everyone: 'everyone in the household',
  adults: 'the adults only',
  person_and_adults: 'the person and the adults',
  only_me: 'only the person',
  owner: 'only whoever added it',
};
const words = (key: string): string =>
  key
    .replace(/(Ids?|Cents|Base64)$/, '')
    .replace(/([A-Z])/g, ' $1')
    .toLowerCase();
const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
/** How many of a list are shown one by one, and how much of a text. Past it, how much there is. */
const MOST = 20,
  LONGEST = 600;
type Called = (id: string) => Name | undefined;
/** Its quotes are what tells a text from what stands beside it, so it has none of its own. */
const quoted = (v: string, most = LONGEST): string =>
  `“${plain(v, most).replace(/[“”„‟❝❞〝〞＂ˮ″‶\u{1F676}-\u{1F678}]/gu, '"')}”`;
const nameOf = (id: string, called: Called): string => {
  const n = called(id);
  return n
    ? `${quoted(plain(n.name, 160) || 'No name', 200)} (${n.kind})`
    : 'something you can’t see, or that isn’t here any more';
};
/** Everything that would go, however much: an id by its name, with what stands behind it, and the rest as it is. */
const goes = (gone: string[], called: Called): string =>
  gone
    .map((g) => {
      const at = g.slice(36).trim();
      return isId(g.slice(0, 36)) ? `${nameOf(g.slice(0, 36), called)}${at && ` ${quoted(at)}`}` : quoted(g.trim());
    })
    .join('; ');
const DAY = /^\d{4}-\d\d-\d\d$/;
/** One value as whoever decides reads it. `key` is ours, from the action's schema, and `v` is the agent's. */
function show(key: string, v: unknown, called: Called, inside = false): string {
  if (v === null) return 'none';
  if (MCP_BLOCKED_KEYS.has(key)) return 'sent, but not shown here';
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
  // Its text, or how long that is where the file itself was left out.
  if (key.endsWith('Base64') && (typeof v === 'number' || typeof v === 'string'))
    return `${key === 'imageBase64' ? 'a picture' : 'a file'} of ${Math.ceil(((typeof v === 'string' ? v.length : v) * 3) / 4096).toLocaleString('en-US')} KB`;
  if (typeof v === 'number')
    return key.endsWith('Cents')
      ? (v / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' })
      : String(v);
  if (Array.isArray(v)) {
    if (!v.length) return 'none';
    const more = v.length - MOST;
    return `${v
      .slice(0, MOST)
      .map((x) => show(key, x, called, true))
      .join('; ')}${more > 0 ? `; and ${more} more` : ''}`;
  }
  if (typeof v === 'object') {
    if (key === 'repeat') return describeRepeat(v as RepeatRule);
    const { type, id } = v as Record<string, unknown>;
    // A link: what it leads to says what kind that is.
    if (typeof type === 'string' && isId(id)) return nameOf(id, called);
    return `(${Object.entries(v)
      .filter(([, x]) => x !== undefined)
      .map(([k, x]) => `${/^[a-z]+$/i.test(k) ? words(k) : quoted(k)}: ${show(k, x, called, true)}`)
      .join(', ')})`;
  }
  const text = String(v);
  if (pointsAt(key) && isId(text)) return nameOf(text, called);
  if (key === 'visibility') return SEES[text] ?? quoted(text);
  // In quotes, so that it can't pass for what we say.
  return !inside && DAY.test(text) ? text : plain(text, 1) ? quoted(text) : 'nothing';
}
/** What is changed comes first, then who will see it, then what else it touches. */
const rank = (k: string): number =>
  k === 'id' ? 0 : k === 'visibility' ? 1 : pointsAt(k) || /^(to|from|for|on|links|records)$/.test(k) ? 2 : 3;
/** Everything a call was sent, by name: each a label of ours and a value of the agent's, kept apart. */
export const describeInput = (input: Record<string, unknown>, called: Called): [label: string, value: string][] =>
  Object.entries(input)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => rank(a) - rank(b))
    .map(([k, v]) => [
      k === 'id' ? capital((isId(v) && called(v)?.kind) || 'item') : capital(words(k)),
      show(k, v, called),
    ]);
/**
 * What each request would do, with the names its reader may see. Read each time, so that it says what is true now. Of one
 * about something its reader can't see, nothing else is said: what was sent can say what that is.
 */
export async function describeRequests(
  requests: { agentActivityId: string; sealed: string; goneSealed: string | null }[],
): Promise<[label: string, value: string][][]> {
  const opened = requests.map((r) => ({
      input: openRequest(r.sealed, r.agentActivityId),
      gone: openGoes(r.goneSealed, r.agentActivityId).gone,
    })),
    describe = (called: Called, whole: (about: unknown[]) => boolean) =>
      opened.map(({ input, gone }): [string, string][] =>
        whole(Object.values(subjectOf(input)))
          ? [
              ...(gone.length ? [['Removes', goes(gone, called)] as [string, string]] : []),
              ...describeInput(input, called),
            ]
          : describeInput(subjectOf(input), called),
      );
  // Once to find out which names it takes, and once with them.
  const ids = new Set<string>();
  describe(
    (id) => void ids.add(id),
    () => true,
  );
  const names = await namesOf([...ids]);
  return describe(
    (id) => names.get(id),
    (about) => about.every((id) => names.has(id as string)),
  );
}

/** Requests that can't be given any more: a day old, or of an agent that isn't connected now. For the system scope. */
export async function expireRequests(): Promise<number> {
  const { rows } = await sql<{ id: string }>`update approvals p set status = 'expired' from agent_activity x
    where x.id = p.agent_activity_id and p.status = 'pending' and (p.expires_at < now() or not exists (
      select 1 from mcp_clients c join agents a on a.id = c.agent_id
      where c.id = x.client_id and c.revoked_at is null and (c.expires_at is null or c.expires_at > now()) and a.enabled))
    returning p.agent_activity_id as id`.execute(db());
  if (rows.length)
    await db()
      .updateTable('agentActivity')
      .set({ outcome: 'expired' })
      .where(
        'id',
        'in',
        rows.map((r) => r.id),
      )
      .execute();
  return rows.length;
}
