import type { ActionInput, ActionOutput } from '@lp/server/api';
import {
  JOURNAL_MEASURES,
  JOURNAL_SUGGEST,
  OFFSET,
  addDays,
  daysBetween,
  hoursOf,
  isOffset,
  offsetText,
  type JournalMeasure,
} from '@lp/shared';
import { ResponsiveLine } from '@nivo/line';
import {
  Activity,
  ArrowLeft,
  ArrowRight,
  Bot,
  Briefcase,
  Check,
  Coffee,
  Gauge,
  Lock,
  Moon,
  NotebookPen,
  Pencil,
  Plus,
  Smile,
  Sprout,
  Tag,
  Trash2,
  Users,
  type LucideIcon,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { ChartFigure, useChartColors } from '../charts.tsx';
import { call, errorText, queryClient, useAct, useAction, useDo, useMe } from '../lib/api.ts';
import { fullDate, longDay, moment, plural } from '../lib/format.ts';
import { dayTicks, opts, tickLabel, valueOf } from '../lib/health.ts';
import { Choose } from '../picker.tsx';
import {
  Badge,
  Confirm,
  Empty,
  Form,
  FormDialog,
  Loading,
  Modal,
  Problem,
  SectionHead,
  GearButton,
  Segmented,
  Tile,
  toast,
  type FieldSpec,
  type Values,
} from '../ui.tsx';

type Day = ActionOutput<'journal.get_day'>;
type DayItem = Day['topics'][number]['items'][number];
type Listed = ActionOutput<'journal.list_items'>;
type ListedItem = Listed[number]['items'][number];
type Compared = ActionOutput<'journal.trends'>['items'][number];
type LogInput = Omit<ActionInput<'journal.log'>, 'date'>;
type LinkTo = (tab: string) => string;

/** The starter topics each have a picture. One a person adds has the plain one. */
const ICONS: Record<string, LucideIcon> = {
  Mood: Smile,
  Stress: Gauge,
  'Food and drink': Coffee,
  'Work and travel': Briefcase,
  People: Users,
  Body: Activity,
  Sleep: Moon,
  'Good habits': Sprout,
};
const JustMe = () => <Lock className="jr-lock" aria-label="Just me" />;
/** A number with a true minus sign, and a plus where which side it is on matters. */
const signed = (v: number) => (v > 0 ? `+${v}` : v < 0 ? `−${-v}` : '0');
const stepText = (x: { steps: number[] | null; openEnded: boolean }, v: number) =>
  x.openEnded && v === x.steps?.at(-1) ? `${v}+` : String(v);
const valueText = (x: Pick<DayItem, 'kind' | 'steps' | 'openEnded'>, v: number) =>
  x.kind === 'offset' ? offsetText(v) : stepText(x, v);

const workoutText = (w: DayItem['recorded'][number]) =>
  `${w.sport.charAt(0).toUpperCase()}${w.sport.slice(1)} ${valueOf(w.minutes, 'min')}`;

export function Journal({ memberId, id, link }: { memberId: string; id: string | undefined; link: LinkTo }) {
  const navigate = useNavigate(),
    me = useMe(),
    view = id === 'trends' || id === 'topics' ? id : 'day';
  if (id && view === 'day') return <OneItem id={id} mine={memberId === me.member.id} link={link} />;
  return (
    <div className="stack lg journal">
      <div className="row between">
        <Segmented
          label="Journal"
          value={view}
          onChange={(v) => void navigate(link(v === 'day' ? 'journal' : `journal/${v}`))}
          options={
            [
              ['day', 'Day'],
              ['trends', 'Trends'],
              ['topics', 'My topics'],
            ] as const
          }
        />
        {memberId === me.member.id && <JournalSettings memberId={memberId} />}
      </div>
      {view === 'day' && <DayPage memberId={memberId} />}
      {view === 'trends' && <Trends memberId={memberId} link={link} />}
      {view === 'topics' && <Topics memberId={memberId} link={link} />}
    </div>
  );
}

/** Who sees it, behind the gear at the top right. */
function JournalSettings({ memberId }: { memberId: string }) {
  const { data: day } = useAction('journal.get_day', { memberId, date: useMe().today }),
    [open, setOpen] = useState(false);
  return (
    day?.visibility && (
      <>
        <GearButton label="Journal settings" onClick={() => setOpen(true)} />
        {open && <Sharing now={day.visibility} onClose={() => setOpen(false)} />}
      </>
    )
  );
}

// ── A day ─────────────────────────────────────────────────────────────────────────────

const refresh = () => queryClient.invalidateQueries({ predicate: (q) => String(q.queryKey[0]).startsWith('journal.') });
/** What is still being saved. One goes after another, so the last tap on a tag is the one that stays. */
let saving: Promise<unknown> = Promise.resolve(),
  left = 0,
  failed = false;
/** Show a tap at once and save it behind. The day is asked for again when the last one is in. */
function logDay(key: [string, ActionInput<'journal.get_day'>], date: string, input: LogInput): void {
  const on = new Set(input.add),
    off = new Set(input.remove),
    values = new Map(input.values?.map((v) => [v.itemId, v.value]));
  if (left++ === 0) failed = false;
  void queryClient.cancelQueries({ queryKey: key });
  queryClient.setQueryData<Day>(
    key,
    (d) =>
      d && {
        ...d,
        topics: d.topics.map((t) => ({
          ...t,
          items: t.items.map((x) => {
            const value = values.get(x.id);
            return on.has(x.id)
              ? { ...x, on: true }
              : off.has(x.id)
                ? { ...x, on: false, offered: false }
                : value === undefined
                  ? x
                  : // One taken off isn't offered on the day again.
                    { ...x, on: value !== null, value, suggested: value === null ? null : x.suggested };
          }),
        })),
      },
  );
  saving = saving
    .then(() => call('journal.log', { date, ...input }))
    .catch((e: unknown) => {
      failed = true;
      toast(errorText(e), { bad: true });
    })
    .finally(() => {
      if (--left === 0) void refresh();
    });
}

function DayPage({ memberId }: { memberId: string }) {
  const me = useMe(),
    [params, setParams] = useSearchParams(),
    run = useDo(),
    asked = params.get('on'),
    on = asked && /^\d{4}-\d{2}-\d{2}$/.test(asked) && asked < me.today ? asked : me.today,
    input = { memberId, date: on },
    [adding, setAdding] = useState<{ id: string; name: string } | null>(null),
    [busy, setBusy] = useState(false);
  const { data: day, error } = useAction('journal.get_day', input);
  if (!day) return error ? <Problem error={error} /> : <Loading />;
  const mine = memberId === me.member.id;
  if (!day.started)
    return mine ? (
      <Empty icon={NotebookPen} title="Start your journal">
        <p>
          Keep how your days go: mood, stress, coffees, late meals, travel, whatever you want to follow. It takes a few
          taps a day, and Trends shows what tends to go with a good night and what doesn’t. Only you and your assistant
          see it, and your assistant never sees what you lock.
        </p>
        <button type="button" className="btn primary" onClick={() => void run('journal.start', {})}>
          Start
        </button>
      </Empty>
    ) : (
      <Empty icon={NotebookPen} title="Nothing to see here">
        <p>A journal is its person’s own. They can share it with the adults of the household from their Journal tab.</p>
      </Empty>
    );
  const go = (d: string) =>
      setParams((x) => {
        if (d >= me.today) x.delete('on');
        else x.set('on', d);
        return x;
      }),
    log = (i: LogInput) => logDay(['journal.get_day', input], on, i),
    items = day.topics.flatMap((t) => t.items),
    offered = day.reviewed ? [] : items.filter((x) => !x.on && (x.offered || x.suggested !== null)),
    // All that is offered, as the server takes it: the tags apart from the numbers.
    usual = {
      add: offered.filter((x) => x.kind === 'tag').map((x) => x.id),
      values: offered.flatMap((x) => (x.suggested === null ? [] : [{ itemId: x.id, value: x.suggested }])),
    },
    // A workout that came in after the day was looked over. Only the person adds it.
    late = day.reviewed && items.some((x) => x.offered && !x.on),
    night = day.lastNight,
    // Another day is on its way: what is on screen isn't its.
    stale = day.date !== on;
  const confirm = async () => {
    setBusy(true);
    // A tap that didn't make it isn't what the person called right. They have been told, and see the day as it is.
    const waiting = left > 0;
    await saving;
    if (waiting && failed) return setBusy(false);
    await run('journal.confirm_day', { date: on, ...usual, seenAt: day.seenAt });
    setBusy(false);
  };
  return (
    <div className="stack" aria-busy={stale}>
      <div className="row between wrap jr-bar">
        <div className="row jr-date">
          <h2>{on === me.today ? `Today, ${longDay(on).replace(/^.*?, /, '')}` : longDay(on)}</h2>
          <div className="jr-week">
            <button type="button" aria-label="Earlier" onClick={() => go(addDays(on, -7))}>
              <ArrowLeft aria-hidden />
            </button>
            {day.week.map((d) => (
              <button
                key={d.date}
                type="button"
                aria-pressed={d.date === on}
                className={d.reviewed ? 'reviewed' : ''}
                title={d.reviewed ? 'Looked over' : d.logged ? 'Not looked over yet' : 'Nothing yet'}
                onClick={() => go(d.date)}
              >
                <span>{longDay(d.date).slice(0, 3)}</span> {Number(d.date.slice(8))}
              </button>
            ))}
            <button type="button" aria-label="Later" disabled={on === me.today} onClick={() => go(addDays(on, 7))}>
              <ArrowRight aria-hidden />
            </button>
          </div>
        </div>
        <div className="row wrap">
          {(night.recovery !== null || night.sleepMinutes !== null) && (
            <p className="meta row">
              <Moon aria-hidden /> {on === me.today ? 'Last night' : 'The night before'}:{' '}
              {[
                night.recovery !== null && `recovery ${Math.round(night.recovery)}`,
                night.sleepMinutes !== null && `slept ${valueOf(night.sleepMinutes, 'min')}`,
              ]
                .filter(Boolean)
                .join(', ')}
            </p>
          )}
          {day.reviewed ? (
            <Badge tint="green">Looked over</Badge>
          ) : (
            mine && (
              <>
                {offered.length > 0 && (
                  <button
                    type="button"
                    className="btn"
                    disabled={busy || stale}
                    onClick={() => log({ ...usual, onlyEmpty: true })}
                  >
                    Fill in my usual
                  </button>
                )}
                <button type="button" className="btn primary" disabled={busy || stale} onClick={() => void confirm()}>
                  <Check aria-hidden /> Looks right
                </button>
              </>
            )
          )}
        </div>
      </div>
      {mine && late && (
        <p className="meta">
          Your tracker added a workout after you looked this day over. Tap it to add it, and again to leave it out.
        </p>
      )}
      {mine && !day.reviewed && (
        <p className="meta">
          {offered.length > 0
            ? 'What is dashed is what you usually have, or what your tracker recorded. Fill them all in at once and change what was different. The day counts once you press Looks right.'
            : 'Press Looks right once the day is complete. Only days you looked over count in Trends.'}
        </p>
      )}
      <div className="jr-topics">
        {day.topics.map((t) => (
          <TopicCard key={t.id} name={t.name} onAdd={mine ? () => setAdding(t) : undefined}>
            {t.items
              .filter((x) => x.kind !== 'tag')
              .map((x) => (
                <Pick
                  key={`${on}${x.id}`}
                  item={x}
                  offered={!day.reviewed}
                  disabled={!mine || stale}
                  onPick={(value) => log({ values: [{ itemId: x.id, value }] })}
                />
              ))}
            <div className="jr-tags">
              {t.items
                .filter((x) => x.kind === 'tag')
                .map((x) => (
                  <button
                    key={x.id}
                    type="button"
                    aria-pressed={x.on}
                    className={x.offered && !x.on ? 'offered' : ''}
                    disabled={!mine || stale}
                    onClick={() => log(x.on ? { remove: [x.id] } : { add: [x.id] })}
                  >
                    {x.name}
                    {x.recorded.length > 0 && <span className="fine">{x.recorded.map(workoutText).join(', ')}</span>}
                    {x.justMe && <JustMe />}
                  </button>
                ))}
            </div>
          </TopicCard>
        ))}
        <TopicCard name="Notes" icon={NotebookPen} all>
          <NotesOf key={on} day={day} date={on} mine={mine} />
        </TopicCard>
      </div>
      {mine && (
        <p className="meta">
          {day.visibility === 'only_me' ? 'Only you' : 'You and the adults'}
          {day.assistant ? `${day.visibility === 'only_me' ? '' : ','} and ${day.assistant}` : ''} can see this.{' '}
          {day.visibility === 'only_me' && !day.assistant ? '' : 'What you lock is yours alone. '}
        </p>
      )}
      {adding && <ItemForm topicId={adding.id} topics={day.topics} onClose={() => setAdding(null)} />}
    </div>
  );
}

const TopicCard = ({
  name,
  icon,
  all,
  onAdd,
  children,
}: {
  name: string;
  icon?: LucideIcon;
  all?: boolean;
  onAdd?: (() => void) | undefined;
  children: ReactNode;
}) => {
  const Icon = icon ?? (Object.hasOwn(ICONS, name) ? ICONS[name]! : Tag);
  return (
    <section className={`card jr-card ${all ? 'all' : ''}`}>
      <header>
        <Icon aria-hidden />
        <h3>{name}</h3>
        {onAdd && (
          <button type="button" className="link row" aria-label={`Add to ${name}`} onClick={onAdd}>
            <Plus aria-hidden /> Add
          </button>
        )}
      </header>
      {children}
    </section>
  );
};
/** The hours either way with a button of their own: as far as the time zones of one country mostly go. */
const NEAR: readonly number[] = [-3, -2, -1, 0, 1, 2, 3];
/** One number, always the same: its name, what it means, and a button for each answer. Pressing the answer clears it. */
function Pick({
  item,
  offered,
  disabled,
  onPick,
}: {
  item: DayItem;
  offered: boolean;
  disabled: boolean;
  onPick: (v: number | null) => void;
}) {
  const at = item.on ? item.value : null,
    hint = !item.on && offered ? item.suggested : null,
    offset = item.kind === 'offset',
    options: readonly number[] = offset ? NEAR : item.steps!,
    // Hours further than the buttons go show on the last one, which asks for them.
    shown = at ?? hint,
    far = offset && shown !== null && !NEAR.includes(shown) ? shown : null,
    [asking, setAsking] = useState(false);
  return (
    <div className={`jr-num ${offset ? 'offset' : ''}`} role="group" aria-label={item.name}>
      <p>
        <span className="strong">
          {item.name} {item.justMe && <JustMe />}
        </span>
        <span className="meta">{item.hint}</span>
      </p>
      <div>
        {options.map((v) => (
          <button
            key={v}
            type="button"
            aria-pressed={v === at}
            className={v === hint ? 'offered' : ''}
            aria-label={v === hint ? `${valueText(item, v)}, suggested` : undefined}
            disabled={disabled}
            onClick={() => onPick(v === at ? null : v)}
          >
            {valueText(item, v)}
          </button>
        ))}
        {offset && (
          <button
            type="button"
            aria-pressed={far !== null && at !== null}
            className={far !== null && at === null ? 'offered' : ''}
            aria-label={
              far === null ? 'Other hours' : `${offsetText(far)}, ${at === null ? 'suggested' : 'other hours'}`
            }
            disabled={disabled}
            onClick={() => setAsking(true)}
          >
            {far === null ? 'Other' : offsetText(far)}
          </button>
        )}
      </div>
      {asking && (
        <FormDialog
          narrow
          title={item.name}
          onClose={() => setAsking(false)}
          submit="Set"
          initial={{
            hours: far === null ? '' : offsetText(Math.abs(far)).slice(1),
            way: far !== null && far < 0 ? 'behind' : 'ahead',
          }}
          fields={[
            {
              name: 'hours',
              label: 'Hours',
              half: true,
              max: 5,
              placeholder: 'Such as 6 or 5:30',
              help: 'Leave it empty to take it off the day.',
            },
            {
              name: 'way',
              label: 'Which way',
              type: 'select',
              half: true,
              options: [
                ['ahead', 'Ahead, later (+)'],
                ['behind', 'Behind, earlier (−)'],
              ],
            },
          ]}
          onSubmit={async (v) => {
            const text = String(v['hours'] ?? '').trim();
            if (!text) return onPick(null);
            const hours = hoursOf(text);
            if (hours === null || !isOffset(hours))
              throw new Error(`Give hours up to ${OFFSET.max}, by the quarter hour, such as 6 or 5:30.`);
            onPick(v['way'] === 'behind' && hours ? -hours : hours);
          }}
        />
      )}
    </div>
  );
}

function NotesOf({ day, date, mine }: { day: Day; date: string; mine: boolean }) {
  const run = useDo(),
    act = useAct(),
    [text, setText] = useState(''),
    [busy, setBusy] = useState(false),
    [editing, setEditing] = useState<Day['notes'][number] | null>(null),
    [deleting, setDeleting] = useState<string | null>(null);
  const items = new Map(day.topics.flatMap((t) => t.items).map((x) => [x.id, x]));
  const changed = (n: Day['notes'][number]) =>
    n.changes
      .map((c) => {
        const x = items.get(c.itemId);
        return c.removed
          ? `took off ${c.name}`
          : c.value === null || !x
            ? c.name
            : `${c.name} ${valueText(x, c.value)}`;
      })
      .join(', ');
  return (
    <div className="jr-notes">
      <div>
        {!day.notes.length && <p className="muted">{mine ? 'Nothing written yet.' : 'Nothing written.'}</p>}
        {day.notes.map((n) => (
          <div key={n.id} className={`jr-note ${n.agentName ? 'theirs' : ''}`}>
            {n.body && <p>{n.body}</p>}
            {n.changes.length > 0 && <p className="meta">Changed: {changed(n)}</p>}
            <div className="row between">
              <p className="meta row">
                {n.agentName && <Bot aria-hidden />}
                {n.agentName ? `${n.agentName}, ` : ''}
                {moment(String(n.createdAt))}
              </p>
              {mine && (
                <span className="row">
                  {n.agentName && n.changes.length > 0 ? (
                    <button
                      type="button"
                      className="link"
                      onClick={() => void run('journal.undo_note', { id: n.id }, 'Taken back')}
                    >
                      Undo
                    </button>
                  ) : (
                    <>
                      {!n.agentName && (
                        <button type="button" className="link" onClick={() => setEditing(n)}>
                          Edit
                        </button>
                      )}
                      <button type="button" className="link" onClick={() => setDeleting(n.id)}>
                        Delete
                      </button>
                    </>
                  )}
                </span>
              )}
            </div>
          </div>
        ))}
      </div>
      {mine && (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            setBusy(true);
            void run('journal.save_note', { date, body: text }).then((saved) => {
              if (saved) setText('');
              setBusy(false);
            });
          }}
        >
          <textarea
            className="input"
            rows={3}
            maxLength={10_000}
            placeholder={day.notes.length ? 'Write more' : 'How was the day?'}
            aria-label="Write a note"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          {text.trim() && (
            <div>
              <button className="btn primary" disabled={busy}>
                Save note
              </button>
            </div>
          )}
        </form>
      )}
      {editing && (
        <FormDialog
          title="Edit note"
          onClose={() => setEditing(null)}
          submit="Save"
          initial={{ body: editing.body }}
          fields={[{ name: 'body', label: 'Note', type: 'textarea', required: true, max: 10_000 }]}
          onSubmit={(v) => act('journal.save_note', { id: editing.id, body: v['body'] })}
        />
      )}
      {deleting && (
        <Confirm
          title="Delete this note?"
          action="Delete"
          onClose={() => setDeleting(null)}
          onConfirm={() => act('journal.delete_note', { id: deleting })}
        />
      )}
    </div>
  );
}

const Sharing = ({ now, onClose }: { now: string; onClose: () => void }) => {
  const act = useAct();
  return (
    <FormDialog
      narrow
      title="Who sees your journal"
      onClose={onClose}
      submit="Save"
      initial={{ visibility: now }}
      intro="Sharing shows it to the adults, and to anyone you gave access to your health in Family. Only you ever write in it, and your assistant if you have one. A tag or number marked Just me is never shown to anyone else, your assistant included."
      fields={[
        {
          name: 'visibility',
          label: 'Who sees it',
          type: 'select',
          options: [
            ['only_me', 'Only me'],
            ['person_and_adults', 'Me and the adults'],
          ],
        },
      ]}
      onSubmit={(v) => act('journal.set_visibility', { visibility: v['visibility'] })}
    />
  );
};

// ── Tags and numbers ──────────────────────────────────────────────────────────────────

const parseSteps = (text: unknown): number[] => {
  const steps = String(text)
    .split(/[\s,]+/)
    .filter(Boolean)
    .map(Number);
  if (steps.length !== 5 || steps.some((n) => !Number.isFinite(n)))
    throw new Error('Give five numbers, such as 0, 1, 2, 3, 4.');
  return steps;
};
const isNumber = (v: Values) => v['kind'] !== 'tag';
/** Add a tag or a number to a topic, or change one. What it is can't change, nor a number's steps once days have it. */
function ItemForm({
  topicId,
  topics,
  item,
  onClose,
}: {
  topicId: string;
  topics: readonly { id: string; name: string }[];
  item?: ListedItem;
  onClose: () => void;
}) {
  const act = useAct();
  const fields: FieldSpec[] = [
    { name: 'name', label: 'Name', required: true, max: 60, placeholder: 'Such as Late coffee' },
    { name: 'topicId', label: 'Topic', type: 'select', options: topics.map((t) => [t.id, t.name] as const) },
    ...(item
      ? []
      : [
          {
            name: 'kind',
            label: 'What it is',
            type: 'select' as const,
            options: [
              ['tag', 'A tag: a day has it or not'],
              ['number', 'A number, from five buttons'],
              ['offset', 'Hours before or after'],
            ] as const,
          },
        ]),
    {
      name: 'hint',
      label: 'What the number means',
      max: 40,
      placeholder: 'Such as cups, or low to great',
      when: isNumber,
    },
    {
      name: 'steps',
      label: 'The five buttons',
      max: 60,
      required: true,
      when: (v) => v['kind'] === 'number' && !item?.days,
    },
    {
      name: 'openEnded',
      label: 'The last one means that or more',
      type: 'check',
      when: (v) => v['kind'] === 'number',
    },
    {
      name: 'suggest',
      label: 'Suggest on a new day',
      type: 'select',
      options: opts(JOURNAL_SUGGEST).filter(([k]) => k !== 'workout'),
      help: 'It counts only once you say the day looks right.',
      when: isNumber,
    },
    {
      name: 'fromWorkouts',
      label: 'Suggest it when my tracker records a workout',
      type: 'check',
      when: (v) => !isNumber(v),
    },
    {
      name: 'justMe',
      label: 'Just me',
      type: 'check',
      help: 'Nobody else sees it, your assistant included.',
    },
    ...(item
      ? [
          {
            name: 'putAway',
            label: 'Put away',
            type: 'check' as const,
            help: 'No longer offered on a day. The days that have it keep it.',
          },
        ]
      : []),
  ];
  // The form hands back only what it shows. What it is stays known for one that is there already.
  const kind = item?.kind;
  return (
    <FormDialog
      title={item ? `Edit ${item.name}` : 'Add a tag or a number'}
      onClose={onClose}
      submit={item ? 'Save' : 'Add'}
      initial={
        item
          ? { ...item, steps: item.steps?.join(', '), fromWorkouts: item.suggest === 'workout' }
          : { topicId, kind: 'tag', steps: '1, 2, 3, 4, 5', suggest: 'none' }
      }
      fields={kind ? fields.map((f) => (f.when ? { ...f, when: (v) => f.when!({ ...v, kind }) } : f)) : fields}
      onSubmit={({ steps, fromWorkouts, ...v }) =>
        act('journal.save_item', {
          ...(v as ActionInput<'journal.save_item'>),
          ...(item ? { id: item.id } : {}),
          ...(fromWorkouts === undefined ? {} : { suggest: fromWorkouts ? 'workout' : 'none' }),
          ...(steps === undefined ? {} : { steps: parseSteps(steps) }),
        })
      }
    />
  );
}
/** What can be done to a tag or a number that is there: change it, merge it into another, or delete it. */
function EditItem({ item, topics, onClose }: { item: ListedItem; topics: Listed; onClose: (gone?: boolean) => void }) {
  const [doing, setDoing] = useState<'edit' | 'merge' | 'delete' | null>(null),
    act = useAct();
  const same = topics
    .flatMap((t) => t.items)
    .filter(
      (x) =>
        x.id !== item.id &&
        x.kind === item.kind &&
        x.justMe === item.justMe &&
        String(x.steps ?? '') === String(item.steps ?? ''),
    );
  if (doing === 'edit')
    return <ItemForm topicId={item.topicId} topics={topics} item={item} onClose={() => onClose()} />;
  if (doing === 'delete')
    return (
      <Confirm
        title={`Delete ${item.name}?`}
        action="Delete"
        onClose={() => onClose()}
        onConfirm={async () => {
          await act('journal.delete_item', { id: item.id });
          onClose(true);
        }}
      >
        It comes off {plural(item.days, 'day')}. To keep them, put it away instead.
      </Confirm>
    );
  return (
    <Modal narrow title={item.name} onClose={() => onClose()}>
      {doing === 'merge' ? (
        <Form
          submit="Merge"
          fields={[
            {
              name: 'intoId',
              label: 'Merge into',
              type: 'select',
              options: same.map((x) => [x.id, x.name] as const),
              help: `Every day with ${item.name} gets this one, and ${item.name} is gone.`,
            },
          ]}
          onSubmit={async (v) => {
            await act('journal.merge_items', { id: item.id, intoId: v['intoId'] });
            onClose(true);
          }}
        >
          <button type="button" className="btn" onClick={() => setDoing(null)}>
            Cancel
          </button>
        </Form>
      ) : (
        <div className="stack">
          <p className="muted">
            On {plural(item.days, 'day')}
            {item.lastOn ? `, last on ${fullDate(item.lastOn)}` : ''}
          </p>
          <div className="row wrap">
            <button type="button" className="btn" onClick={() => setDoing('edit')}>
              <Pencil aria-hidden /> Edit
            </button>
            {same.length > 0 && (
              <button type="button" className="btn" onClick={() => setDoing('merge')}>
                Merge into another
              </button>
            )}
            <button type="button" className="btn" onClick={() => setDoing('delete')}>
              <Trash2 aria-hidden /> Delete
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}

function Topics({ memberId, link }: { memberId: string; link: LinkTo }) {
  const mine = memberId === useMe().member.id,
    act = useAct(),
    { data: topics, error } = useAction('journal.list_items', { memberId }),
    [adding, setAdding] = useState<string | null>(null),
    [open, setOpen] = useState<string | null>(null),
    [topic, setTopic] = useState<{ id: string; name: string; doing: 'rename' | 'delete' } | null>(null);
  if (!topics) return error ? <Problem error={error} /> : <Loading />;
  if (!topics.length && !mine) return <Empty icon={NotebookPen} title="Nothing to see here" />;
  const item = topics.flatMap((t) => t.items).find((x) => x.id === open);
  return (
    <>
      <div className="jr-lists">
        {topics.map((t) => (
          <section key={t.id} className="card stack">
            <div className="pad-x">
              <SectionHead title={t.name}>
                {mine && (
                  <span className="row">
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={`Rename ${t.name}`}
                      onClick={() => setTopic({ ...t, doing: 'rename' })}
                    >
                      <Pencil aria-hidden />
                    </button>
                    {!t.items.length && (
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={`Delete ${t.name}`}
                        onClick={() => setTopic({ ...t, doing: 'delete' })}
                      >
                        <Trash2 aria-hidden />
                      </button>
                    )}
                  </span>
                )}
              </SectionHead>
            </div>
            <div className="list flush">
              {t.items.map((x) => (
                <div key={x.id}>
                  <Link className="grow" to={link(`journal/${x.id}`)}>
                    <span className="title">{x.name}</span>{' '}
                    <span className="meta">
                      {x.kind === 'number' &&
                        `${x.steps![0]} to ${stepText(x, x.steps![4]!)}${x.hint ? `, ${x.hint}` : ''} · `}
                      {x.kind === 'offset' && x.hint && `${x.hint} · `}
                      {plural(x.days, 'day')}
                    </span>
                  </Link>
                  {x.putAway && <Badge>Put away</Badge>}
                  {x.justMe && (
                    <Badge>
                      <Lock className="jr-lock" aria-hidden /> Just me
                    </Badge>
                  )}
                  {mine && (
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={`Change ${x.name}`}
                      onClick={() => setOpen(x.id)}
                    >
                      <Pencil aria-hidden />
                    </button>
                  )}
                </div>
              ))}
            </div>
            {mine && (
              <div className="pad-x">
                <button type="button" className="btn" onClick={() => setAdding(t.id)}>
                  <Plus aria-hidden /> Add to {t.name}
                </button>
              </div>
            )}
          </section>
        ))}
        {mine && topics.length > 0 && <NewTopic />}
      </div>
      {mine && !topics.length && (
        <Empty icon={NotebookPen} title="No journal yet">
          <p>Start it on the Day page, and your topics show here.</p>
        </Empty>
      )}
      {mine && topics.length > 0 && (
        <p className="meta">
          Rename a tag and every day follows. Two that mean the same can be merged. A tag you stop using can be put
          away, and its days are kept.
        </p>
      )}
      {adding && <ItemForm topicId={adding} topics={topics} onClose={() => setAdding(null)} />}
      {item && <EditItem item={item} topics={topics} onClose={() => setOpen(null)} />}
      {topic?.doing === 'rename' && (
        <FormDialog
          narrow
          title={`Rename ${topic.name}`}
          submit="Save"
          onClose={() => setTopic(null)}
          initial={topic}
          fields={[{ name: 'name', label: 'Name', required: true, max: 60 }]}
          onSubmit={(v) => act('journal.save_topic', { id: topic.id, name: v['name'] })}
        />
      )}
      {topic?.doing === 'delete' && (
        <Confirm
          title={`Delete ${topic.name}?`}
          action="Delete"
          onClose={() => setTopic(null)}
          onConfirm={() => act('journal.delete_topic', { id: topic.id })}
        >
          It has no tags or numbers.
        </Confirm>
      )}
    </>
  );
}
function NewTopic() {
  const act = useAct(),
    [made, setMade] = useState(0);
  return (
    <section className="card pad stack">
      <SectionHead title="New topic" sub="Tags and numbers are added inside a topic, here or on the day itself" />
      <Form
        key={made}
        submit="Add"
        fields={[{ name: 'name', label: 'Name', required: true, max: 60, placeholder: 'Such as Medication' }]}
        onSubmit={async (v) => {
          await act('journal.save_topic', { name: v['name'] });
          setMade((n) => n + 1);
        }}
      />
    </section>
  );
}

// ── Trends ────────────────────────────────────────────────────────────────────────────

const UNIT: Record<JournalMeasure, string> = {
  'recovery-score': 'points',
  'sleep-duration': 'min',
  'heart-rate-variability': 'ms',
  'resting-heart-rate': 'bpm',
};
const show = (m: JournalMeasure, v: number) => (m === 'recovery-score' ? String(v) : valueOf(v, UNIT[m]));
const change = (m: JournalMeasure, v: number) =>
  `${signed(v)} ${Math.abs(v) === 1 && UNIT[m] === 'points' ? 'point' : UNIT[m]}`;
const isGood = (m: JournalMeasure, v: number) => v > 0 === JOURNAL_MEASURES[m].up;
/** What is compared: a tag, or a number from where it divides the days. */
const compareName = (x: { name: string; kind: string; hint: string; orMore: number | null }) =>
  x.kind === 'offset'
    ? `${x.name}, any ${x.hint || 'hours either way'}`
    : x.orMore === null
      ? x.name
      : `${x.name}, ${x.orMore} or more`;
const DAYS = [
  ['90', '90 days'],
  ['365', 'A year'],
  ['3650', 'All'],
] as const;

function Trends({ memberId, link }: { memberId: string; link: LinkTo }) {
  const [m, setM] = useState<JournalMeasure>('recovery-score'),
    [days, setDays] = useState<(typeof DAYS)[number][0]>('90'),
    { data: t, error } = useAction('journal.trends', { memberId, measure: m, days: Number(days) });
  if (!t) return error ? <Problem error={error} /> : <Loading />;
  // While another measure is on its way, what is shown is still the last one's, and says so.
  const of = JOURNAL_MEASURES[t.measure],
    known = t.items
      .filter((x) => x.difference !== null)
      .sort((a, b) => Math.abs(b.difference!) - Math.abs(a.difference!)),
    few = t.items.filter((x) => x.difference === null),
    max = Math.max(1, ...known.map((x) => Math.abs(x.difference!)));
  const row = (x: Compared) => (
    <Link key={x.id} className="item jr-row" to={link(`journal/${x.id}`)}>
      <span>
        <span className="title">
          {compareName(x)} {x.justMe && <JustMe />}
        </span>
        <span className="meta">{plural(x.withDays, 'day')}</span>
      </span>
      <span className="jr-effect" aria-hidden>
        <i
          hidden={!x.difference}
          className={isGood(t.measure, x.difference!) ? 'good' : 'bad'}
          style={{ width: `${(Math.abs(x.difference!) / max) * 50}%`, [x.difference! < 0 ? 'right' : 'left']: '50%' }}
        />
      </span>
      <span className="jr-diff">
        <span className="strong">{change(t.measure, x.difference!)}</span>
        <span className="meta">
          {show(t.measure, x.with!)} with, {show(t.measure, x.without!)} without
        </span>
      </span>
    </Link>
  );
  const clear = known.filter((x) => x.clear),
    chance = known.filter((x) => !x.clear);
  return (
    <>
      <div className="row between wrap">
        <div className="row wrap">
          <span className="strong">Compare with</span>
          <Choose
            className="slim"
            label="Compare with"
            value={m}
            onChange={setM}
            options={Object.entries(JOURNAL_MEASURES).map(
              ([k, x]) => [k as JournalMeasure, `${x.name}, ${x.when}`] as const,
            )}
          />
        </div>
        <Segmented label="How far back" value={days} onChange={setDays} options={DAYS} />
      </div>
      {!known.length && !few.length ? (
        <Empty icon={NotebookPen} title="Nothing to compare yet">
          <p>
            {t.reviewedDays
              ? `None of the ${plural(t.reviewedDays, 'day')} you looked over has ${of.name.toLowerCase()} measured after it.`
              : 'Days count once you press Looks right on them. A few weeks of them start to show something.'}
          </p>
        </Empty>
      ) : (
        <>
          <section className="card stack">
            <div className="pad-x">
              <SectionHead
                title="Stands out"
                sub={`Average ${of.name.toLowerCase()} ${of.when}, on days with it and days without. ${plural(t.comparedDays, 'day')} compared.`}
              />
            </div>
            {clear.length ? (
              <div className="list flush">{clear.map(row)}</div>
            ) : (
              <p className="muted pad-x">Nothing yet.</p>
            )}
          </section>
          {chance.length > 0 && (
            <section className="card stack">
              <div className="pad-x">
                <SectionHead
                  title="Could be chance"
                  sub="The difference is small next to how much your days vary anyway"
                />
              </div>
              <div className="list flush">{chance.map(row)}</div>
            </section>
          )}
          {few.length > 0 && (
            <section className="card pad stack">
              <SectionHead
                title="Not enough days yet"
                sub="It takes 5 days with something, and 5 without, to compare"
              />
              <div className="chips">
                {few.map((x) => (
                  <Link key={x.id} className="chip" to={link(`journal/${x.id}`)}>
                    <span>
                      {compareName(x)}, {plural(x.withDays, 'day')}
                    </span>
                  </Link>
                ))}
              </div>
            </section>
          )}
          <p className="meta">These show what tends to go together. They can’t show that one thing caused the other.</p>
        </>
      )}
    </>
  );
}

function OneItem({ id, mine, link }: { id: string; mine: boolean; link: LinkTo }) {
  const colors = useChartColors(),
    navigate = useNavigate(),
    { data: x, error } = useAction('journal.get_item', { id, days: 90 }),
    // Its own person can change it here too.
    { data: topics } = useAction('journal.list_items', {}, mine),
    [editing, setEditing] = useState(false);
  const back = (
    <div>
      <Link className="link row" to={link('journal/trends')}>
        <ArrowLeft aria-hidden /> Trends
      </Link>
    </div>
  );
  if (!x || x.id !== id)
    return (
      <div className="stack lg journal">
        {back}
        {error ? <Problem error={error} /> : <Loading />}
      </div>
    );
  const item = topics?.flatMap((t) => t.items).find((y) => y.id === id),
    topic = topics?.find((t) => t.id === x.topicId)?.name,
    marked = x.chart.filter((c) => c.had).length,
    long = daysBetween(x.from, x.to) > 200;
  return (
    <div className="stack lg journal">
      {back}
      <SectionHead
        title={x.kind === 'tag' ? x.name : compareName(x)}
        sub={[
          topic,
          x.justMe && 'Just me',
          item && `on ${plural(item.days, 'day')}`,
          item?.lastOn && `last on ${fullDate(item.lastOn)}`,
        ]
          .filter(Boolean)
          .join(' · ')}
      >
        {item && (
          <button type="button" className="btn" onClick={() => setEditing(true)}>
            <Pencil aria-hidden /> {x.kind === 'tag' ? 'Edit tag' : 'Edit number'}
          </button>
        )}
      </SectionHead>
      <div className="cards jr-measures">
        {x.measures.map((c) => {
          const of = JOURNAL_MEASURES[c.key];
          return (
            <div key={c.key} className="card pad stat">
              <span className="meta">
                {of.name}, {of.when}
              </span>
              {c.difference === null ? (
                <>
                  <span className="stat-value">Not yet</span>
                  <span className="meta">
                    {plural(c.withDays, 'day')} with it and {c.withoutDays} without. It takes 5 of each.
                  </span>
                </>
              ) : (
                <>
                  <span className={`stat-value ${c.clear ? (isGood(c.key, c.difference) ? 'success' : 'danger') : ''}`}>
                    {change(c.key, c.difference)}
                  </span>
                  <span className="meta">
                    {show(c.key, c.with!)} with, {show(c.key, c.without!)} without
                  </span>
                  {!c.clear && (
                    <span>
                      <Badge>Could be chance</Badge>
                    </span>
                  )}
                </>
              )}
            </div>
          );
        })}
      </div>
      {x.chart.length > 1 && (
        <section className="card pad">
          <ChartFigure
            title="Recovery, with the mornings after it marked"
            summary={`${marked} of ${plural(x.chart.length, 'morning')} marked, in the last 90 days.`}
            table={{
              head: ['Morning', 'Recovery', 'The day before'],
              rows: [...x.chart]
                .reverse()
                .map((c) => [
                  fullDate(c.on),
                  String(Math.round(c.value)),
                  c.had === null ? 'Not known' : c.had ? 'Yes' : 'No',
                ]),
            }}
          >
            <ResponsiveLine
              data={[{ id: 'Recovery', data: x.chart.map((c) => ({ x: c.on, y: c.value, had: c.had })) }]}
              theme={colors.nivo}
              colors={[colors.axis]}
              lineWidth={1.5}
              enableGridX={false}
              margin={{ top: 12, right: 16, bottom: 32, left: 40 }}
              xScale={{ type: 'time', format: '%Y-%m-%d', precision: 'day', useUTC: true }}
              yScale={{ type: 'linear', min: 0, max: 100 }}
              axisBottom={{
                format: (d: Date) => tickLabel(d.toISOString().slice(0, 10), long),
                tickValues: dayTicks(x.chart[0]!.on, x.chart.at(-1)!.on, 4).map((d) => new Date(`${d}T00:00:00Z`)),
              }}
              axisLeft={{ tickValues: 5 }}
              gridYValues={5}
              animate={false}
              pointSize={11}
              pointSymbol={({ datum }) =>
                (datum as unknown as { had: boolean | null }).had ? (
                  <circle r={5.5} fill={colors.accent} stroke={colors.panel} strokeWidth={2} />
                ) : (
                  <g />
                )
              }
            />
          </ChartFigure>
        </section>
      )}
      <div className="split even">
        <section className="card stack">
          <div className="pad-x">
            <SectionHead title="Often on the same day" sub="These may explain part of the difference" />
          </div>
          {x.together.length ? (
            <div className="list flush">
              {x.together.map((o) => (
                <Link key={o.id} className="item" to={link(`journal/${o.id}`)}>
                  <span className="grow title">
                    {o.name} {o.justMe && <JustMe />}
                  </span>
                  <span className="meta">{plural(o.days, 'day')}</span>
                </Link>
              ))}
            </div>
          ) : (
            <p className="muted pad-x">Nothing yet.</p>
          )}
        </section>
        <section className="card stack">
          <div className="pad-x">
            <SectionHead title="Latest days with it" />
          </div>
          {x.latest.length ? (
            <div className="list flush">
              {x.latest.slice(0, 6).map((d) => (
                <Link
                  key={d.on}
                  className="item"
                  to={`${link('journal')}${link('').includes('?') ? '&' : '?'}on=${d.on}`}
                >
                  <Tile icon={Moon} />
                  <span className="grow">
                    <span className="title">
                      {fullDate(d.on)}
                      {d.value === null ? '' : `: ${valueText(x, d.value)}`}
                    </span>
                    <span className="meta">
                      {d.recovery === null
                        ? 'No recovery the next morning'
                        : `Recovery ${Math.round(d.recovery)} the next morning`}
                    </span>
                  </span>
                </Link>
              ))}
            </div>
          ) : (
            <p className="muted pad-x">Nothing yet.</p>
          )}
        </section>
      </div>
      {editing && item && (
        <EditItem
          item={item}
          topics={topics!}
          onClose={(gone) => {
            setEditing(false);
            if (gone) void navigate(link('journal/topics'));
          }}
        />
      )}
    </div>
  );
}
