import { describeRepeat, type RepeatRule } from '@lp/shared';
import { sql } from 'kysely';
import { MCP_BLOCKED_KEYS, approvalContext } from '../core/action.ts';
import { openSealed } from '../core/crypto.ts';
import { db } from '../db/db.ts';

const of = (table: string, name: string, key: string): string => `(select ${name} from ${table} where id = x.${key})`;
const whose = of('members', 'name', 'member_id');
/** Every kind of thing an agent can point at: its table, what it is called, and what tells one from another. */
export const NAMED: Record<string, [kind: string, name: string]> = {
  members: ['person', 'x.name'],
  tasks: ['task', 'x.title'],
  task_categories: ['category', 'x.name'],
  projects: ['project', 'x.name'],
  milestones: ['milestone', `concat_ws(' · ', x.name, ${of('projects', 'name', 'project_id')})`],
  work_items: ['work item', 'x.title'],
  budget_lines: [
    'budget line',
    `concat_ws(' · ', x.name, ${of('projects', 'name', 'project_id')}, ${of('trips', 'name', 'trip_id')})`,
  ],
  trips: ['trip', 'x.name'],
  itinerary_items: ['itinerary item', `concat_ws(' · ', x.title, x.day, ${of('trips', 'name', 'trip_id')})`],
  packing_items: ['packing item', `concat_ws(' · ', x.name, ${of('trips', 'name', 'trip_id')})`],
  purchases: ['purchase', 'x.item'],
  purchase_categories: ['purchase category', 'x.name'],
  warranties: ['warranty', `concat_ws(' · ', x.name, ${of('purchases', 'item', 'purchase_id')})`],
  rooms: ['room', `concat_ws(' · ', x.name, ${of('purchases', 'item', 'home_id')})`],
  paints: [
    'paint',
    `concat_ws(' · ', nullif(x.brand, ''), nullif(x.color, ''), nullif(x.place, ''), ${of('rooms', 'name', 'room_id')})`,
  ],
  autos: ['car', 'x.name'],
  auto_readings: ['mileage', `concat_ws(' · ', x.miles, x.read_on, ${of('autos', 'name', 'auto_id')})`],
  auto_services: [
    'work on a car',
    `concat_ws(' · ', x.done_on, nullif(x.other, ''), ${of('autos', 'name', 'auto_id')})`,
  ],
  routines: [
    'routine maintenance',
    `concat_ws(' · ', (select title from tasks where routine_id = x.id and deleted_at is null order by completed_at desc nulls first, id desc limit 1), ${of('autos', 'name', 'auto_id')}, ${of('purchases', 'item', 'purchase_id')})`,
  ],
  parts: ['part', `concat_ws(' · ', x.name, ${of('part_kinds', 'name', 'kind_id')})`],
  part_kinds: ['kind of part', 'x.name'],
  spec_cards: ['card of sizes', 'x.name'],
  spec_lines: ['size', `concat_ws(' · ', x.name, nullif(x.value, ''))`],
  contacts: ['contact', 'x.display_name'],
  contact_households: ['household', 'x.name'],
  contact_relationship_types: ['kind of relationship', 'x.label'],
  contact_methods: [
    'way to reach',
    `concat_ws(' · ', x.kind, x.value, ${of('contacts', 'display_name', 'contact_id')})`,
  ],
  contact_addresses: [
    'address',
    `concat_ws(' · ', x.formatted, ${of('contacts', 'display_name', 'contact_id')}, ${of('contact_households', 'name', 'contact_household_id')})`,
  ],
  contact_employment: [
    'job',
    `concat_ws(' · ', nullif(x.job_title, ''), ${of('contacts', 'display_name', 'organization_id')}, ${of('contacts', 'display_name', 'contact_id')})`,
  ],
  contact_notes: ['note', `concat_ws(' · ', x.noted_on, ${of('contacts', 'display_name', 'contact_id')}, x.body)`],
  contact_documents: [
    'attached file',
    `concat_ws(' · ', nullif(x.title, ''), ${of('documents', 'name', 'document_id')}, x.source_url, ${of('contacts', 'display_name', 'contact_id')})`,
  ],
  contact_relationships: [
    'relationship',
    `concat_ws(' · ', ${of('contacts', 'display_name', 'from_contact_id')}, ${of('contact_relationship_types', 'label', 'type_id')}, ${of('contacts', 'display_name', 'to_contact_id')})`,
  ],
  contact_dates: [
    'date',
    `concat_ws(' · ', coalesce(nullif(x.label, ''), x.kind), x.month || '/' || x.day, ${of('contacts', 'display_name', 'contact_id')})`,
  ],
  documents: ['file', 'x.name'],
  folders: ['folder', 'x.name'],
  identity_documents: ['ID', `concat_ws(' · ', replace(x.type, '_', ' '), ${whose})`],
  health_tests: ['lab draw', `concat_ws(' · ', nullif(x.name, ''), x.collected_on, ${whose})`],
  health_results: ['result', `concat_ws(' · ', ${of('health_biomarkers', 'name', 'biomarker_id')}, ${whose})`],
  health_biomarkers: ['biomarker', 'x.name'],
  health_biomarker_targets: [
    'optimal range',
    `concat_ws(' · ', ${of('health_biomarkers', 'name', 'biomarker_id')}, ${whose})`,
  ],
  health_providers: ['doctor', 'x.name'],
  health_care_team: [
    'doctor of the care team',
    `concat_ws(' · ', ${of('health_providers', 'name', 'provider_id')}, ${whose})`,
  ],
  health_medications: ['medication', 'x.name'],
  health_medication_ingredients: [
    'ingredient',
    `concat_ws(' · ', x.name, ${of('health_medications', 'name', 'medication_id')})`,
  ],
  health_medication_courses: [
    'course of medication',
    `concat_ws(' · ', ${of('health_medications', 'name', 'medication_id')}, x.started_on, ${whose})`,
  ],
  health_vision_prescriptions: ['eye prescription', `concat_ws(' · ', x.eye, x.examined_on, ${whose})`],
  health_conditions: ['condition', `concat_ws(' · ', x.name, ${whose})`],
  health_notes: ['health note', `concat_ws(' · ', nullif(x.title, ''), x.noted_on, ${whose}, x.body)`],
  health_documents: [
    'health file',
    `concat_ws(' · ', nullif(x.title, ''), (select name from documents where health_document_id = x.id), ${whose})`,
  ],
  health_visits: [
    'visit',
    `concat_ws(' · ', x.visit_on, nullif(x.reason, ''), ${of('health_providers', 'name', 'provider_id')}, ${whose})`,
  ],
  health_insurance: ['insurance card', `concat_ws(' · ', x.insurer, x.kind, ${whose})`],
  journal_topics: ['journal topic', 'x.name'],
  journal_items: ['journal item', 'x.name'],
  journal_notes: ['journal note', `concat_ws(' · ', x.entry_date, x.body)`],
  notifications: ['notification', 'x.title'],
};
interface Name {
  kind: string;
  name: string;
}
const EVERY_NAME = Object.entries(NAMED)
  .map(
    ([table, [kind, name]]) =>
      `select x.id, '${kind}' as kind, ${name} as name from ${table} x, asked where x.id = asked.id`,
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

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const isId = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);
/** Text someone else wrote, on one line, with nothing in it that hides or turns round what is beside it. */
const plain = (v: string, most: number): string => {
  const one = v
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}\u200B\u2060\uFEFF]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return one.length > most ? `${one.slice(0, most)}… (${one.length.toLocaleString('en-US')} characters in all)` : one;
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
/** One value as whoever decides reads it. `key` is ours, from the action's schema, and `v` is the agent's. */
function show(key: string, v: unknown, called: Called, inside = false): string {
  if (v === null) return 'none';
  if (MCP_BLOCKED_KEYS.has(key)) return 'sent, but not shown here';
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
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
    const { type, ...rest } = v as Record<string, unknown>;
    // A link: what it leads to says what kind that is.
    if (typeof type === 'string' && isId(rest['id'])) return show(type, rest['id'], called);
    return `(${Object.entries(v)
      .filter(([, x]) => x !== undefined)
      .map(([k, x]) => `${words(k)}: ${show(k, x, called, true)}`)
      .join(', ')})`;
  }
  const text = String(v);
  if (key.endsWith('Base64'))
    return `${key === 'imageBase64' ? 'a picture' : 'a file'} of ${Math.ceil((text.length * 3) / 4096).toLocaleString('en-US')} KB`;
  if (isId(text)) {
    const n = called(text);
    return n
      ? `“${plain(n.name || 'No name', 160)}” (${n.kind})`
      : 'something you can’t see, or that isn’t here any more';
  }
  if (key === 'visibility') return SEES[text] ?? text;
  const said = plain(text, LONGEST);
  // In a list its quotes are what tells it from what stands beside it, so it has none of its own.
  return inside ? `“${said.replace(/[“”]/g, '"')}”` : said || 'nothing';
}
/** What is changed comes first, then who will see it, then what else it touches. */
const rank = (k: string, v: unknown): number =>
  k === 'id' ? 0 : k === 'visibility' ? 1 : isId(v) || /Ids?$|^(to|from|for|on|links|records)$/.test(k) ? 2 : 3;
/** Everything a call was sent, by name: each a label of ours and a value of the agent's, kept apart. */
export const describeInput = (input: Record<string, unknown>, called: Called): [label: string, value: string][] =>
  Object.entries(input)
    .filter(([, v]) => v !== undefined)
    .sort(([a, x], [b, y]) => rank(a, x) - rank(b, y))
    .map(([k, v]) => [
      k === 'id' ? capital((isId(v) && called(v)?.kind) || 'item') : capital(words(k)),
      show(k, v, called),
    ]);
/** What each request would do, with the names its reader may see. Read each time, so that it says what is true now. */
export async function describeRequests(
  requests: { agentActivityId: string; inputSealed: string }[],
): Promise<[label: string, value: string][][]> {
  const inputs = requests.map(
    (r) =>
      JSON.parse(openSealed(r.inputSealed, approvalContext(r.agentActivityId)).toString('utf8')) as Record<
        string,
        unknown
      >,
  );
  // Once to find out which names it takes, and once with them.
  const ids = new Set<string>();
  for (const i of inputs) describeInput(i, (id) => void ids.add(id));
  const names = await namesOf([...ids]);
  return inputs.map((i) => describeInput(i, (id) => names.get(id)));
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
