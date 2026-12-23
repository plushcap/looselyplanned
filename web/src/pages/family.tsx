import type { ActionInput, ActionOutput } from '@lp/server/api';
import { ID_TYPES, type IdType } from '@lp/shared';
import {
  BookUser,
  Car,
  Check,
  Eye,
  EyeOff,
  Globe,
  IdCard,
  Pencil,
  Plus,
  Shield,
  TriangleAlert,
  Trash2,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router';
import { Dropzone, ItemFiles } from '../files.tsx';
import { call, errorText, isAdult, send, uploadFile, useAct, useAction, useDo, useMe } from '../lib/api.ts';
import { fullDate, inDays } from '../lib/format.ts';
import {
  Avatar,
  Badge,
  Confirm,
  FormDialog,
  Loading,
  Modal,
  PageHead,
  Problem,
  SectionHead,
  Tile,
  fileHref,
  toast,
  type FieldSpec,
  type Values,
} from '../ui.tsx';
import { Insurance } from './insurance.tsx';
import { LinkedTasks } from './tasks.tsx';

export const ROLE_NAME: Record<string, string> = { owner: 'Owner', adult: 'Adult', teen: 'Teen', kid: 'Kid' };
const ID_ICON: Record<string, LucideIcon> = {
  passport: BookUser,
  global_entry: Globe,
  drivers_license: Car,
  social_security: Shield,
  state_id: IdCard,
  other: IdCard,
};
const numberName = (t: string): string => (t === 'global_entry' ? 'Known Traveler Number' : 'Number');
type Id = ActionOutput<'family.list_ids'>[number] & {
  id: string;
  last4: string | null;
  daysLeft: number | null;
  hasNumber: boolean;
  renewalTaskId: string | null;
  remindMonthsBefore: number | null;
};
const half = (name: string, label: string, more: Partial<FieldSpec> = {}): FieldSpec => ({
  name,
  label,
  max: 200,
  half: true,
  ...more,
});
const TYPE_FIELDS: Record<IdType, FieldSpec[]> = {
  passport: [
    half('form', 'Book or card', {
      type: 'select',
      options: [
        ['book', 'Book'],
        ['card', 'Card'],
      ],
    }),
    half('country', 'Issuing country'),
    half('surname', 'Surname'),
    half('givenNames', 'Given names'),
    half('nationality', 'Nationality'),
    half('dateOfBirth', 'Date of birth', { type: 'date' }),
    half('placeOfBirth', 'Place of birth'),
    half('authority', 'Authority'),
  ],
  global_entry: [half('linkedPassportId', 'Linked passport', { type: 'select', half: false })],
  drivers_license: [
    half('state', 'State'),
    half('class', 'Class'),
    half('realId', 'REAL ID', { type: 'check' }),
    half('permit', 'It is a learner’s permit', { type: 'check' }),
  ],
  social_security: [half('nameOnCard', 'Name on the card', { half: false })],
  state_id: [half('state', 'State'), half('realId', 'REAL ID', { type: 'check' })],
  other: [half('label', 'What it is'), half('issuer', 'Issued by')],
};
function IdForm({
  memberId,
  type,
  edit,
  onClose,
  passports,
}: {
  memberId: string;
  type: IdType;
  edit?: ActionOutput<'ids.get'>;
  onClose: () => void;
  passports: Id[];
}) {
  const act = useAct(),
    me = useMe(),
    adult = isAdult(me),
    own = TYPE_FIELDS[type].map((f) =>
      f.name === 'linkedPassportId'
        ? { ...f, options: [['', 'None'], ...passports.map((p) => [p.id, `${p.holder}’s passport`] as const)] as const }
        : f,
    );
  const fields: FieldSpec[] = [
    {
      name: 'number',
      label: edit ? `${numberName(type)} (leave empty to keep it)` : numberName(type),
      max: 40,
      autoComplete: 'off',
    },
    ...(edit?.hasNumber
      ? [
          {
            name: 'noNumber',
            label: 'Remove the number kept here',
            type: 'check',
            when: (v) => !v['number'],
          } satisfies FieldSpec,
        ]
      : []),
    ...own,
    ...(type === 'social_security'
      ? []
      : [
          half('issuedOn', 'Issued', { type: 'date' }),
          half('expiresOn', 'Expires', { type: 'date' }),
          half('remindMonthsBefore', 'Remind this many months before', { type: 'number', half: false }),
        ]),
    {
      name: 'visibility',
      label: 'Who can see it',
      type: 'select',
      options: [
        ['person_and_adults', 'The person and adults'],
        ...(adult ? [['adults', 'Adults only'] as const] : []),
        ...(memberId === me.member.id ? [['only_me', 'Only me'] as const] : []),
      ],
    },
    ...(edit
      ? []
      : [
          {
            name: 'scan',
            label: 'Scan or photo',
            type: 'file',
            accept: 'image/jpeg,image/png,image/webp,application/pdf',
            help: 'Encrypted. Agents can never open it.',
          } satisfies FieldSpec,
        ]),
  ];
  return (
    <FormDialog
      title={`${edit ? 'Edit' : 'Add'} ${ID_TYPES[type].replace(/^[A-Z](?=[a-z]+( ID)?$)/, (c) => c.toLowerCase())}`}
      submit={edit ? 'Save' : 'Add ID'}
      onClose={onClose}
      fields={fields}
      initial={
        edit ? { ...edit, label: '', ...edit.fields, number: '' } : { remindMonthsBefore: type === 'passport' ? 9 : 2 }
      }
      onSubmit={async (v: Values) => {
        const details = Object.fromEntries(
          own.map((f) => [f.name, v[f.name]]).filter(([, x]) => x !== '' && x !== null && x !== undefined),
        );
        const input = {
          fields: details,
          visibility: v['visibility'],
          ...(v['number'] ? { number: v['number'] } : v['noNumber'] ? { number: null } : {}),
          ...(type === 'social_security'
            ? {}
            : { issuedOn: v['issuedOn'], expiresOn: v['expiresOn'], remindMonthsBefore: v['remindMonthsBefore'] }),
        };
        if (edit) {
          await act('ids.update', { id: edit.id, ...input });
          return;
        }
        const { id } = await act('ids.create', { memberId, type, ...input } as ActionInput<'ids.create'>);
        // The ID itself is saved by now: a scan that fails can be added again from its card.
        if (v['scan'])
          await uploadFile(v['scan'], { kind: 'id', identityDocumentId: id }).catch((e: unknown) =>
            toast(`The ID is saved, but its scan isn’t: ${errorText(e)}`, { bad: true }),
          );
      }}
    />
  );
}
/** A scan shows the whole number, so it asks again who you are first, here, before the scan opens in a tab. */
async function openScan(id: string): Promise<void> {
  try {
    await send('POST', '/reauth/check', { body: {} });
  } catch (e) {
    toast(errorText(e), { bad: true });
    return;
  }
  const tab = window.open(fileHref(id), '_blank');
  if (tab) tab.opener = null;
  else location.assign(fileHref(id));
}
function IdDetails({
  id,
  can,
  passports,
  onClose,
}: {
  id: string;
  can: boolean;
  passports: Id[];
  onClose: () => void;
}) {
  const { data: d, error, refetch } = useAction('ids.get', { id }),
    go = useDo(),
    [open, setOpen] = useState<'edit' | 'delete' | null>(null),
    [place, setPlace] = useState(false);
  if (open === 'edit' && d)
    return (
      <IdForm
        memberId={d.memberId}
        type={d.type as IdType}
        edit={d}
        passports={passports}
        onClose={() => setOpen(null)}
      />
    );
  if (open === 'delete')
    return (
      <Confirm
        title="Delete this ID"
        action="Delete"
        onClose={onClose}
        onConfirm={async () => {
          await go('ids.delete', { id }, 'ID deleted');
        }}
      >
        Its scans are deleted too.
      </Confirm>
    );
  return (
    <Modal title={d?.label ?? 'ID'} onClose={onClose}>
      {!d ? (
        error ? (
          <Problem error={error} />
        ) : (
          <Loading />
        )
      ) : (
        <>
          <dl className="kv">
            <div>
              <dt>{numberName(d.type)}</dt>
              <dd className="mono">{d.hasNumber ? `•••• ${d.numberLast4 ?? ''}` : 'Not given'}</dd>
            </div>
            {TYPE_FIELDS[d.type as IdType].map((f) => {
              const v = (d.fields as Values)[f.name];
              return v === undefined ? null : (
                <div key={f.name}>
                  <dt>{f.label}</dt>
                  <dd>
                    {f.name === 'placeOfBirth' && !place ? (
                      <button type="button" className="link" onClick={() => setPlace(true)}>
                        Show
                      </button>
                    ) : f.type === 'check' ? (
                      v ? (
                        'Yes'
                      ) : (
                        'No'
                      )
                    ) : f.type === 'date' ? (
                      fullDate(v)
                    ) : f.name === 'linkedPassportId' ? (
                      (passports.find((p) => p.id === v)?.holder ?? 'Another passport')
                    ) : (
                      String(v).replace(/^(book|card)$/, (x) => x[0]!.toUpperCase() + x.slice(1))
                    )}
                  </dd>
                </div>
              );
            })}
            {d.type !== 'social_security' && (
              <>
                <div>
                  <dt>Issued</dt>
                  <dd>{fullDate(d.issuedOn)}</dd>
                </div>
                <div>
                  <dt>Expires</dt>
                  <dd>{fullDate(d.expiresOn)}</dd>
                </div>
              </>
            )}
          </dl>
          <h3>Scans</h3>
          {d.scans.length > 0 && (
            <div className="card list flush">
              {d.scans.map((s) => (
                <div key={s.id}>
                  <button type="button" className="link grow title" onClick={() => void openScan(s.id)}>
                    {s.name}
                  </button>
                  {can && (
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={`Delete ${s.name}`}
                      onClick={() => void go('documents.delete', { id: s.id }, 'Scan deleted').then(() => refetch())}
                    >
                      <Trash2 aria-hidden />
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
          {can && (
            <Dropzone
              text="Drop the front, back or photo page"
              kind="id"
              to={{ identityDocumentId: id }}
              onDone={() => void refetch()}
            />
          )}
          {can && (
            <div className="dlg-foot">
              <button type="button" className="btn bad" onClick={() => setOpen('delete')}>
                Delete
              </button>
              <button type="button" className="btn primary" onClick={() => setOpen('edit')}>
                <Pencil aria-hidden />
                Edit
              </button>
            </div>
          )}
        </>
      )}
    </Modal>
  );
}
function IdCardView({ d, can, passports }: { d: Id; can: boolean; passports: Id[] }) {
  const [value, setValue] = useState<string | null>(null),
    [open, setOpen] = useState(false),
    go = useDo(),
    forever = d.type === 'social_security';
  // A number left on screen hides itself.
  useEffect(() => {
    if (!value) return;
    const t = setTimeout(() => setValue(null), 60_000);
    return () => clearTimeout(t);
  }, [value]);
  const soon = d.daysLeft !== null && d.daysLeft <= 30 * Math.max(d.remindMonthsBefore ?? 2, 1);
  return (
    <section className="card pad stack sm" aria-label={d.label}>
      <div className="row between wrap">
        <div className="row" style={{ gap: 12 }}>
          <Tile icon={ID_ICON[d.type]!} />
          <h3>{d.label}</h3>
        </div>
        {forever ? (
          <Badge>On file</Badge>
        ) : d.daysLeft === null ? (
          <Badge>No expiry</Badge>
        ) : soon ? (
          <Badge tint="amber" icon={TriangleAlert}>
            {d.daysLeft < 0 ? 'Expired' : `Expires ${inDays(d.daysLeft)}`}
          </Badge>
        ) : (
          <Badge tint="green" icon={Check}>
            Active
          </Badge>
        )}
      </div>
      <dl className="kv">
        <div>
          <dt>{numberName(d.type)}</dt>
          <dd className="mono" aria-live="polite">
            {value ?? (d.hasNumber ? `•••• ${d.last4 ?? ''}` : 'Not given')}
          </dd>
        </div>
        {
          <div>
            <dt>Expires</dt>
            <dd>{forever ? 'Does not expire' : fullDate('expiresOn' in d ? d.expiresOn : null)}</dd>
          </div>
        }
      </dl>
      <div className="row wrap">
        {d.hasNumber && (
          <button
            type="button"
            className="btn quiet"
            onClick={() =>
              value
                ? setValue(null)
                : void call('ids.reveal', { id: d.id }).then(
                    (r) => setValue(r.value),
                    (e: unknown) => toast(errorText(e), { bad: true }),
                  )
            }
          >
            {value ? (
              <>
                <EyeOff aria-hidden />
                Hide
              </>
            ) : (
              <>
                <Eye aria-hidden />
                Show number
              </>
            )}
          </button>
        )}
        <button type="button" className="link" onClick={() => setOpen(true)} aria-label={`Details of ${d.label}`}>
          Details
        </button>
        {d.renewalTaskId ? (
          <Link className="link" to={`/tasks/${d.renewalTaskId}`}>
            Renewal task
          </Link>
        ) : (
          can &&
          soon &&
          !forever && (
            <button
              type="button"
              className="link"
              onClick={() => void go('family.create_renewal_task', { id: d.id }, 'Renewal task added')}
            >
              Add a renewal task
            </button>
          )
        )}
      </div>
      {open && <IdDetails id={d.id} can={can} passports={passports} onClose={() => setOpen(false)} />}
    </section>
  );
}
/** Who else may work with this person's health: each person chooses for themselves, and an adult for a Teen or a Kid. */
function HealthAccess({ p }: { p: ActionOutput<'family.get'> }) {
  const me = useMe(),
    go = useDo(),
    people = useAction('family.list', {}).data ?? [],
    own = p.id === me.member.id,
    whose = own ? 'your' : `${p.name}’s`,
    grown = p.role === 'owner' || p.role === 'adult',
    may = own
      ? me.access.health === 'all' || me.access.health === 'own'
      : isAdult(me) && !grown && me.access.health === 'all' && me.access.family === 'all',
    // A Kid's role has no Health to use it with.
    others = people.filter((x) => x.id !== p.id && x.role !== 'kid');
  if (me.access.health === 'none' || !others.length) return null;
  return (
    <section className="stack">
      <SectionHead
        title="Health access"
        sub={`${
          may
            ? `Allow these people, and their agents, to work with ${whose} health records.`
            : own
              ? 'Your role can’t change this.'
              : grown
                ? `Only ${p.name} can change this.`
                : `Only ${p.name} or an adult can change this.`
        } For an adult who already sees them in the app, it adds their agent.`}
      />
      <div className="card list flush">
        {others.map((x) => (
          <div key={x.id}>
            <input
              id={`health-${x.id}`}
              type="checkbox"
              disabled={!may}
              checked={p.healthAccess.includes(x.id)}
              onChange={(e) =>
                void go('members.set_health_access', { id: p.id, givenTo: x.id, allowed: e.target.checked }, 'Saved')
              }
            />
            <label className="grow" htmlFor={`health-${x.id}`}>
              <span className="title">{x.name}</span>
              <span className="meta">
                {[x.role && ROLE_NAME[x.role], x.agentName ? `Agent: ${x.agentName}` : 'No agent yet']
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            </label>
          </div>
        ))}
      </div>
    </section>
  );
}
function Person({ id }: { id: string }) {
  const { data: p, error } = useAction('family.get', { id }),
    me = useMe(),
    act = useAct(),
    [open, setOpen] = useState<'edit' | 'pick' | IdType | null>(null),
    all = me.access.family === 'all',
    can = all || (me.access.family === 'own' && id === me.member.id);
  if (!p || p.id !== id) return error ? <Problem error={error} /> : <Loading />;
  // With only their own health, it is theirs and that of whoever gave them access.
  const ownHealth = me.access.health === 'own' && (id === me.member.id || p.healthAccess.includes(me.member.id));
  const ids = p.ids as Id[],
    passports = ids.filter((i) => i.type === 'passport'),
    age = p.birthDate
      ? Number(me.today.slice(0, 4)) -
        Number(p.birthDate.slice(0, 4)) -
        (me.today.slice(5) < p.birthDate.slice(5) ? 1 : 0)
      : null;
  const facts: [string, string | null][] = [
    ['Legal name', p.legalName],
    ['Date of birth', p.birthDate && fullDate(p.birthDate)],
    ['Phone', p.phone],
    ['Email', p.email],
    ['School or work', p.schoolOrWork],
    ['Allergies', p.allergies],
    ['Emergency contact', p.emergencyContact],
  ];
  return (
    <div className="stack lg">
      <section className="card pad stack">
        <div className="row between wrap">
          <div className="row" style={{ gap: 16 }}>
            <Avatar name={p.name} tint={p.tint} size="lg" />
            <div>
              <h2>{p.name}</h2>
              <p className="meta">
                {[ROLE_NAME[p.role], age !== null && `Age ${age}`, p.agent && `Agent: ${p.agent.name}`]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
            </div>
          </div>
          {can && (
            <div className="row wrap">
              <button type="button" className="btn" onClick={() => setOpen('edit')}>
                <Pencil aria-hidden />
                Edit details
              </button>
              <button type="button" className="btn primary" onClick={() => setOpen('pick')}>
                <Plus aria-hidden />
                Add ID
              </button>
            </div>
          )}
        </div>
        <hr className="hr" />
        <dl className="facts-grid">
          {facts.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v || 'Not given'}</dd>
            </div>
          ))}
        </dl>
      </section>
      <section className="stack">
        <SectionHead
          title="IDs"
          sub="Numbers are encrypted and show only their last 4 characters. Showing a full number asks you to sign in again."
        />
        {ids.length ? (
          <div className="cards">
            {ids.map((d) => (
              <IdCardView key={d.id} d={d} can={can} passports={passports} />
            ))}
          </div>
        ) : (
          <p className="muted">No IDs yet.</p>
        )}
      </section>
      {(me.access.health === 'all' || me.access.health === 'view' || ownHealth) && (
        <Insurance memberId={id} can={me.access.health === 'all' || ownHealth} />
      )}
      <HealthAccess p={p} />
      <LinkedTasks
        tasks={p.tasks}
        link={{ type: 'person', id }}
        name={p.name}
        sub={`Tasks about ${p.name}, whoever they are assigned to`}
      />
      <ItemFiles
        of={{ type: 'person', id }}
        folder={p.folder}
        root="Family"
        hint="Drop a birth certificate, school or medical record"
      />
      {open === 'edit' && (
        <FormDialog
          title={`Edit ${p.name}’s details`}
          submit="Save"
          onClose={() => setOpen(null)}
          initial={{ ...p, tint: String(p.tint) }}
          fields={[
            half('name', 'Name', { required: true, max: 60 }),
            half('tint', 'Color', {
              type: 'select',
              options: [
                ['0', 'Plum'],
                ['1', 'Rose'],
                ['2', 'Amber'],
                ['3', 'Green'],
                ['4', 'Coral'],
              ],
            }),
            half('legalName', 'Legal name'),
            half('birthDate', 'Date of birth', { type: 'date' }),
            half('phone', 'Phone', { type: 'tel', max: 40 }),
            half('email', 'Email', { type: 'email', max: 320 }),
            half('schoolOrWork', 'School or work'),
            half('allergies', 'Allergies', { half: false, max: 1000 }),
            half('emergencyContact', 'Emergency contact', { half: false, max: 300 }),
          ]}
          onSubmit={({ tint, ...v }) =>
            act('family.update_profile', {
              id,
              ...Object.fromEntries(Object.entries(v).map(([k, x]) => [k, x || null])),
              tint: Number(tint),
            } as ActionInput<'family.update_profile'>)
          }
        />
      )}
      {open === 'pick' && (
        <Modal narrow title={`Add an ID for ${p.name}`} onClose={() => setOpen(null)}>
          <div className="card list">
            {(Object.keys(ID_TYPES) as IdType[]).map((t) => (
              <button
                type="button"
                className="item"
                key={t}
                style={{ width: '100%', textAlign: 'left' }}
                onClick={() => setOpen(t)}
              >
                <Tile icon={ID_ICON[t]!} />
                <span className="title">
                  {ID_TYPES[t]}
                  {t === 'drivers_license' && ' or permit'}
                </span>
              </button>
            ))}
          </div>
        </Modal>
      )}
      {open && open in ID_TYPES && (
        <IdForm memberId={id} type={open as IdType} passports={passports} onClose={() => setOpen(null)} />
      )}
    </div>
  );
}
export default function Family() {
  const me = useMe(),
    { id = me.member.id } = useParams(),
    { data, error } = useAction('family.list', {}),
    all = me.access.family === 'all';
  if (!data) return error ? <Problem error={error} /> : <Loading />;
  const people = all ? data : data.filter((p) => p.id === me.member.id);
  return (
    <>
      <PageHead
        title="Family"
        sub={all ? 'Personal details and IDs for everyone in the household' : 'Your details and IDs'}
      >
        {me.access.settings === 'all' && (
          <Link className="btn" to="/settings/roles">
            <Plus aria-hidden />
            Add family member
          </Link>
        )}
      </PageHead>
      <div className={people.length > 1 ? 'split nav-left' : 'stack'}>
        {people.length > 1 && (
          <nav className="card scroll-x" style={{ margin: 0, padding: 12, flexWrap: 'wrap' }} aria-label="People">
            {people.map((p) => (
              <Link
                key={p.id}
                to={`/family/${p.id}`}
                aria-current={p.id === id ? 'page' : undefined}
                className="row grow"
                style={{
                  padding: 12,
                  borderRadius: 12,
                  minWidth: 180,
                  border: `1px solid ${p.id === id ? 'var(--control)' : 'transparent'}`,
                  background: p.id === id ? 'var(--sunken)' : 'none',
                }}
              >
                <Avatar name={p.name} tint={p.tint} size="md" />
                <span>
                  <span className="strong">{p.name}</span>
                  <br />
                  <span className="meta">{p.role && ROLE_NAME[p.role]}</span>
                </span>
              </Link>
            ))}
          </nav>
        )}
        <Person key={id} id={id} />
      </div>
    </>
  );
}
