import type { ActionInput, ActionOutput } from '@lp/server/api';
import {
  CARE_ROLES,
  CONDITION_STATUSES,
  PROVIDER_KINDS,
  VISIT_KINDS,
  VISIT_STATUSES,
  type ResultStatus,
} from '@lp/shared';
import {
  Archive,
  ArchiveRestore,
  Building2,
  CalendarCheck,
  CalendarClock,
  CalendarPlus,
  ClipboardList,
  FileHeart,
  FlaskConical,
  Globe,
  IdCard,
  Mail,
  Pencil,
  Phone,
  Pill,
  Plus,
  Printer,
  Stethoscope,
  Syringe,
  Trash2,
  Upload,
  UserRound,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import { ContactForm } from '../contact-form.tsx';
import { useAct, useAction, useDo, useMe } from '../lib/api.ts';
import { findContacts, type Choice } from '../lib/choices.ts';
import { clock, fullDate, plural } from '../lib/format.ts';
import type { PickFrom } from '../picker.tsx';
import {
  Back,
  Badge,
  Confirm,
  Empty,
  FormDialog,
  Loading,
  Modal,
  Problem,
  SectionHead,
  Tile,
  type Tint,
  type Values,
} from '../ui.tsx';
import {
  DocumentList,
  NoteForm,
  NotesList,
  StatusBadge,
  UploadForm,
  VISIBILITY,
  decimal,
  doseText,
  f,
  half,
  healthPath,
  label,
  medicationChoices,
  notVaccine,
  numbers,
  opts,
  testFields,
  valueText,
} from './health.tsx';
import { VaccineForm } from './health-vaccines.tsx';

type VisitRow = ActionOutput<'health.list_visits'>[number];
type VisitFull = ActionOutput<'health.get_visit'>;
const STATUS_TINT: Record<string, Tint> = { planned: 'plum', done: 'green', cancelled: 'quiet', missed: 'amber' };
/** "Dental with Bright Smiles": what a visit was, as a list names it. */
const visitTitle = (v: { kind: string; provider: string | null }) =>
  `${label(VISIT_KINDS, v.kind)}${v.provider ? ` with ${v.provider}` : ''}`;
const when = (v: { visitOn: string; visitTime: string | null }) =>
  `${fullDate(v.visitOn)}${v.visitTime ? ` at ${clock(v.visitTime)}` : ''}`;
const print = () => window.print();

/**
 * Whom a visit can be with: the person's doctors first, then the household's others, then its other shared contacts (as
 * "c:<id>", which makes them one of the person's doctors).
 */
function useVisitDoctors(memberId: string): PickFrom {
  const entries = useAction('health.list_care_team', { memberId, show: 'current' }).data ?? [],
    // One doctor may have an entry for the person alone and one for others to see.
    team = [...new Map(entries.toReversed().map((t) => [t.providerId, t])).values()].toReversed(),
    { access } = useMe(),
    providers = useAction('health.list_providers', {}).data ?? [];
  const doctors: Choice[] = [
    ...team.map((t) => ({
      id: t.providerId,
      name: `${t.provider} (${label(CARE_ROLES, t.role).toLowerCase()})`,
      group: 'Their doctors',
    })),
    ...providers
      .filter((p) => p.contactId && !team.some((t) => t.providerId === p.id))
      .map((p) => ({ id: p.id, name: p.name, meta: label(PROVIDER_KINDS, p.kind), group: 'The household’s doctors' })),
  ];
  // A contact found by a phone number, say, may be one of the doctors.
  const doctorOf = new Map<string | null, string>([
    ...providers.map((p) => [p.contactId, p.id] as const),
    ...team.map((t) => [t.contactId, t.providerId] as const),
  ]);
  return {
    none: 'None',
    options: doctors,
    find:
      access.shared_contacts === 'none'
        ? undefined
        : findContacts({ view: 'shared' }, (c) => {
            const doctor = doctorOf.get(c.id);
            return doctor
              ? (doctors.find((d) => d.id === doctor) ?? null)
              : { ...c, id: `c:${c.id}`, group: 'Other contacts' };
          }),
  };
}
/** A choice of "c:<id>" goes to the server as the contact. */
const withDoctor = (v: Values): Values => {
  const p = String(v['providerId'] ?? '');
  return p.startsWith('c:') ? { ...v, providerId: undefined, contactId: p.slice(2) } : v;
};

function visitFields(doctors: PickFrom) {
  return [
    half('visitOn', 'Day', { type: 'date', required: true }),
    half('visitTime', 'Time', { type: 'time' }),
    half('kind', 'Kind', { type: 'select', options: opts(VISIT_KINDS) }),
    half('providerId', 'With', { type: 'pick', pick: doctors }),
    f('reason', 'Why', { max: 500, placeholder: 'Yearly physical' }),
    f('visibility', 'Who sees it', { type: 'select', options: VISIBILITY }),
  ];
}

const VisitItem = ({ v, to }: { v: VisitRow; to: string }) => (
  <Link className="item" to={to}>
    <Tile icon={v.status === 'planned' ? CalendarClock : CalendarCheck} tint={STATUS_TINT[v.status] ?? 'quiet'} />
    <span className="grow">
      <span className="title">{visitTitle(v)}</span>
      <span className="meta">{[when(v), v.reason].filter(Boolean).join(' · ')}</span>
    </span>
    {v.status !== 'planned' && v.status !== 'done' && <Badge>{label(VISIT_STATUSES, v.status)}</Badge>}
  </Link>
);

// ── On the overview ───────────────────────────────────────────────────────────────────

export function NextVisits({ memberId, link }: { memberId: string; link: (t: string) => string }) {
  const { data, error } = useAction('health.list_visits', { memberId, status: 'planned', limit: 3 });
  return (
    <section className="card stack">
      <div className="pad-x">
        <SectionHead title="Next visits" />
      </div>
      {error && <Problem error={error} />}
      {data &&
        (data.length ? (
          <div className="list flush">
            {data.map((v) => (
              <VisitItem key={v.id} v={v} to={link(`visits/${v.id}`)} />
            ))}
          </div>
        ) : (
          <p className="muted pad-x">
            Nothing planned. <Link to={link('visits')}>Plan a visit</Link>
          </p>
        ))}
    </section>
  );
}

type Doctor = ActionOutput<'health.list_care_team'>[number];

/** Who looks after the person now, on the overview; the Doctors tab has the rest. */
export function CareTeam({ memberId, can, link }: { memberId: string; can: boolean; link: (t: string) => string }) {
  const { data, error } = useAction('health.list_care_team', { memberId, show: 'current' }),
    [open, setOpen] = useState(false);
  return (
    <section className="card stack">
      <div className="pad-x">
        <SectionHead title="Doctors">
          <Link className="btn" to={link('doctors')}>
            All doctors
          </Link>
        </SectionHead>
      </div>
      {error && <Problem error={error} />}
      {data &&
        (data.length ? (
          <div className="list flush">
            {data.map((t) => (
              <DoctorRow key={t.id} t={t} />
            ))}
          </div>
        ) : (
          <p className="muted pad-x">
            Nobody yet.{' '}
            {can && (
              <button type="button" className="link" onClick={() => setOpen(true)}>
                Add their doctor
              </button>
            )}
          </p>
        ))}
      {open && <ContactForm care={{ memberId }} onClose={() => setOpen(false)} />}
    </section>
  );
}

/** The Doctors tab: the person's doctors now, and the ones they no longer see, kept for their history. */
export function Doctors({ memberId, can }: { memberId: string; can: boolean }) {
  const { data, error } = useAction('health.list_care_team', { memberId }),
    run = useDo(),
    act = useAct(),
    [open, setOpen] = useState<Doctor | 'new' | null>(null),
    { access } = useMe(),
    // The practice whose doctor is being named.
    [naming, setNaming] = useState<Doctor | null>(null),
    [removing, setRemoving] = useState<Doctor | null>(null);
  if (!data) return error ? <Problem error={error} /> : <Loading />;
  const current = data.filter((t) => t.current),
    past = data.filter((t) => !t.current);
  const actions = (t: Doctor) =>
    can && (
      <>
        <button type="button" className="icon-btn" aria-label={`Edit ${t.provider}`} onClick={() => setOpen(t)}>
          <Pencil aria-hidden />
        </button>
        {t.current ? (
          <button
            type="button"
            className="icon-btn"
            aria-label={`Archive ${t.provider}`}
            onClick={() => void run('health.archive_care_team', { id: t.id }, `${t.provider} archived`)}
          >
            <Archive aria-hidden />
          </button>
        ) : (
          <>
            <button
              type="button"
              className="icon-btn"
              aria-label={`Bring back ${t.provider}`}
              onClick={() =>
                void run('health.archive_care_team', { id: t.id, archived: false }, `${t.provider} brought back`)
              }
            >
              <ArchiveRestore aria-hidden />
            </button>
            <button
              type="button"
              className="icon-btn"
              aria-label={`Delete ${t.provider}`}
              onClick={() => setRemoving(t)}
            >
              <Trash2 aria-hidden />
            </button>
          </>
        )}
      </>
    );
  return (
    <div className="stack lg">
      <SectionHead title="Doctors" sub="Doctors, dentists and others who look after them, from Contacts">
        {can && (
          <button type="button" className="btn primary" onClick={() => setOpen('new')}>
            <Plus aria-hidden />
            Add a doctor
          </button>
        )}
      </SectionHead>
      <section className="card clip">
        {current.length ? (
          <PracticeGroups
            rows={current}
            actions={actions}
            onName={can ? setNaming : undefined}
            onSet={can && access.shared_contacts === 'all' ? setOpen : undefined}
          />
        ) : (
          <Empty icon={Stethoscope} title="No doctors yet">
            Add their doctor, dentist and eye doctor. Each is a shared contact.
          </Empty>
        )}
      </section>
      {past.length > 0 && (
        <>
          <SectionHead title="Archived" sub="Doctors they no longer see, kept with their visits and records" />
          <section className="card">
            <div className="list flush">
              {past.map((t) => (
                <DoctorRow key={t.id} t={t} wide>
                  {actions(t)}
                </DoctorRow>
              ))}
            </div>
          </section>
        </>
      )}
      {open === 'new' && <ContactForm care={{ memberId }} onClose={() => setOpen(null)} />}
      {open && open !== 'new' && <EditDoctor memberId={memberId} t={open} onClose={() => setOpen(null)} />}
      {naming && (
        <ContactForm
          care={{ memberId, entry: naming }}
          practice={{ id: naming.contactId!, name: naming.provider }}
          onClose={() => setNaming(null)}
        />
      )}
      {removing && (
        <Confirm
          title={`Delete ${removing.provider}?`}
          action="Delete"
          onClose={() => setRemoving(null)}
          onConfirm={() => act('health.remove_care_team', { id: removing.id })}
        >
          They come off this person’s doctors for good. Their contact, visits and records stay.
        </Confirm>
      )}
    </div>
  );
}

/** The person's doctors under the practice each one works at, with what the practice's doctors share said once. */
function PracticeGroups({
  rows,
  actions,
  onName,
  onSet,
}: {
  rows: Doctor[];
  actions: (t: Doctor) => ReactNode;
  onName: ((t: Doctor) => void) | undefined;
  onSet: ((t: Doctor) => void) | undefined;
}) {
  // Those with no practice come last, and need no heading when nobody has one.
  const groups = [...Map.groupBy(rows, (t) => t.practice?.id ?? '')].sort(([a], [b]) => Number(!a) - Number(!b));
  return groups.map(([id, own], i) => {
    const p = own[0]!.practice,
      // Visits with nobody in particular there. The practice's own row says so itself, when it has one.
      seen =
        !own.some((t) => t.contactId === id) &&
        [
          p?.lastVisitOn && `Last visit to the practice ${fullDate(p.lastVisitOn)}`,
          p?.nextVisitOn && `Next visit ${fullDate(p.nextVisitOn)}`,
        ]
          .filter(Boolean)
          .join(' · '),
      booking = p?.booking && /^https?:\/\//i.test(p.booking) ? p.booking : null;
    return (
      <section key={id} aria-label={p?.name ?? 'No practice set'}>
        {i > 0 && <hr className="hr" />}
        {(p || groups.length > 1) && (
          <div className="row" style={{ padding: '10px 12px 10px 16px', background: 'var(--folder)' }}>
            {p && <Tile icon={Building2} tint="green" />}
            <span className="grow">
              {p ? (
                <Link className="title" to={`/contacts/${p.id}`}>
                  <strong>{p.name}</strong>
                </Link>
              ) : (
                <span className="title">No practice set</span>
              )}
              {p && <span className="meta">{[p.address, p.phone].filter(Boolean).join(' · ')}</span>}
              {seen && <span className="meta">{seen}</span>}
            </span>
            {p?.phone && (
              <a className="icon-btn" href={`tel:${p.phone}`} aria-label={`Call ${p.name}`}>
                <Phone aria-hidden />
              </a>
            )}
            {booking && (
              <a
                className="icon-btn"
                href={booking}
                target="_blank"
                rel="noreferrer noopener"
                aria-label={`Book a visit with ${p!.name}`}
              >
                <CalendarPlus aria-hidden />
              </a>
            )}
          </div>
        )}
        <div className="list flush">
          {own.map((t) => (
            <DoctorRow
              key={t.id}
              t={t}
              wide
              place={!p ? 'none' : t.contactId === p.id ? 'practice' : 'doctor'}
              onName={onName}
              onSet={onSet}
            >
              {actions(t)}
            </DoctorRow>
          ))}
        </div>
      </section>
    );
  });
}

/**
 * One of a person's doctors. `place` is where it stands under a practice's heading: a doctor there, the practice itself,
 * which the heading already names and says how to reach, or a doctor whose practice isn't known.
 */
function DoctorRow({
  t,
  wide,
  place,
  onName,
  onSet,
  children,
}: {
  t: Doctor;
  wide?: boolean;
  place?: 'doctor' | 'practice' | 'none';
  onName?: ((t: Doctor) => void) | undefined;
  onSet?: ((t: Doctor) => void) | undefined;
  children?: ReactNode;
}) {
  const role = label(CARE_ROLES, t.role),
    itself = place === 'practice',
    unnamed = itself && t.providerKind === 'clinic' && t.role !== 'pharmacy',
    specialty = t.practice?.specialty;
  const what = [
    !itself && role,
    unnamed && 'No doctor named yet',
    t.isPrimary && t.current && 'Primary',
    place === 'doctor'
      ? // "Dentist · Dentist" says nothing more.
        specialty?.toLowerCase() !== role.toLowerCase() && specialty
      : wide && [t.jobTitle, t.employer].filter(Boolean).join(', '),
    wide && place !== 'practice' && t.city,
  ];
  const [website, booking] = [t.website, itself ? null : t.booking].map((v) =>
    v && /^https?:\/\//i.test(v) ? v : null,
  );
  const when = [
    t.endedOn && `Until ${fullDate(t.endedOn)}`,
    wide && t.startedOn && `Since ${fullDate(t.startedOn)}`,
    wide && t.lastVisitOn && `Last visit ${fullDate(t.lastVisitOn)}`,
    t.nextVisitOn && t.current && `Next visit ${fullDate(t.nextVisitOn)}`,
  ];
  return (
    <div>
      <Tile icon={Stethoscope} tint={!t.current ? 'quiet' : t.isPrimary ? 'green' : 'quiet'} />
      <span className="grow">
        {itself ? (
          <span className="title">{role}</span>
        ) : t.contactId ? (
          <Link className="title" to={`/contacts/${t.contactId}`}>
            {t.provider}
          </Link>
        ) : (
          <span className="title">{t.provider}</span>
        )}
        <span className="meta">{[...what, ...when].filter(Boolean).join(' · ')}</span>
        {unnamed && onName && (
          <button type="button" className="link small" onClick={() => onName(t)}>
            <Plus aria-hidden />
            Name their doctor
          </button>
        )}
        {place === 'none' && onSet && t.contactId && t.providerKind === 'physician' && (
          <button type="button" className="link small" onClick={() => onSet(t)}>
            <Plus aria-hidden />
            Set their practice
          </button>
        )}
        {wide && t.notes && <span className="meta">{t.notes}</span>}
        {(website || booking) && (
          <span className="row wrap small">
            {website && (
              <a
                className="link"
                href={website}
                target="_blank"
                rel="noreferrer noopener"
                aria-label={`${t.provider}’s website`}
              >
                <Globe aria-hidden />
                Website
              </a>
            )}
            {booking && (
              <a
                className="link"
                href={booking}
                target="_blank"
                rel="noreferrer noopener"
                aria-label={`Book a visit with ${t.provider}`}
              >
                <CalendarPlus aria-hidden />
                Book a visit
              </a>
            )}
          </span>
        )}
      </span>
      {t.phone && !itself && (
        <a className="icon-btn" href={`tel:${t.phone}`} aria-label={`Call ${t.provider}`}>
          <Phone aria-hidden />
        </a>
      )}
      {wide && t.email && (
        <a className="icon-btn" href={`mailto:${t.email}`} aria-label={`Email ${t.provider}`}>
          <Mail aria-hidden />
        </a>
      )}
      {children}
    </div>
  );
}

/** Change a doctor: their place on this person's team and their contact, in the one form Contacts uses. */
function EditDoctor({ memberId, t, onClose }: { memberId: string; t: Doctor; onClose: () => void }) {
  const { data, error } = useAction('contacts.get', { id: t.contactId! });
  if (data) return <ContactForm contact={data} care={{ memberId, entry: t }} onClose={onClose} />;
  return (
    <Modal title={`Edit ${t.provider}`} onClose={onClose}>
      {error ? <Problem error={error} /> : <Loading />}
    </Modal>
  );
}

// ── Visits ────────────────────────────────────────────────────────────────────────────

export function Visits({ memberId, can, link }: { memberId: string; can: boolean; link: (t: string) => string }) {
  const { data, error } = useAction('health.list_visits', { memberId }),
    me = useMe(),
    providers = useVisitDoctors(memberId),
    act = useAct(),
    nav = useNavigate(),
    [open, setOpen] = useState(false);
  const planned = data?.filter((v) => v.status === 'planned') ?? [],
    rest = data?.filter((v) => v.status !== 'planned') ?? [];
  return (
    <div className="stack lg">
      <SectionHead title="Planned" sub="On the calendar, each with a prep sheet">
        {can && (
          <button type="button" className="btn primary" onClick={() => setOpen(true)}>
            <Plus aria-hidden />
            Plan a visit
          </button>
        )}
      </SectionHead>
      {error && <Problem error={error} />}
      {!data ? (
        !error && <Loading />
      ) : planned.length ? (
        <div className="card list">
          {planned.map((v) => (
            <VisitItem key={v.id} v={v} to={link(`visits/${v.id}`)} />
          ))}
        </div>
      ) : (
        <p className="muted">Nothing planned.</p>
      )}
      {data && (
        <>
          <SectionHead title="Before" sub="What came of each: draws, prescriptions, answers and the summary" />
          {rest.length ? (
            <div className="card list">
              {rest.map((v) => (
                <VisitItem key={v.id} v={v} to={link(`visits/${v.id}`)} />
              ))}
            </div>
          ) : (
            <Empty icon={CalendarCheck} title="No visits yet" />
          )}
        </>
      )}
      {open && (
        <FormDialog
          title="Plan a visit"
          submit="Save"
          onClose={() => setOpen(false)}
          initial={{ visitOn: me.today, kind: 'checkup' }}
          fields={visitFields(providers)}
          onSubmit={async (v) => {
            const { id } = await act('health.save_visit', {
              memberId,
              ...withDoctor(v),
            } as ActionInput<'health.save_visit'>);
            void nav(healthPath(`visits/${id}`, memberId));
          }}
        />
      )}
    </div>
  );
}

type Open = 'edit' | 'done' | 'cancel' | 'delete' | 'draw' | 'course' | 'vaccine' | 'upload' | 'note' | null;
export function Visit({ id, can }: { id: string; can: boolean }) {
  const { data: v, error } = useAction('health.get_visit', { id }),
    me = useMe(),
    providers = useVisitDoctors(v?.memberId ?? me.member.id),
    act = useAct(),
    nav = useNavigate(),
    [open, setOpen] = useState<Open>(null);
  if (!v) return error ? <Problem error={error} /> : <Loading />;
  const planned = v.status === 'planned',
    done = v.status === 'done';
  return (
    <div className="stack lg">
      <div className="page-head">
        <div>
          <Back to={healthPath('visits', v.memberId)}>Visits</Back>
          <h2>{visitTitle(v)}</h2>
          <p className="meta">
            {when(v)}
            {v.reason && ` · ${v.reason}`}
            {v.contactId && (
              <>
                {' · '}
                <Link to={`/contacts/${v.contactId}`}>{v.provider}’s contact</Link>
              </>
            )}
          </p>
        </div>
        <div className="row wrap">
          <Badge tint={STATUS_TINT[v.status] ?? 'quiet'}>{label(VISIT_STATUSES, v.status)}</Badge>
          {can && (
            <>
              <button type="button" className="btn" onClick={() => setOpen('edit')}>
                <Pencil aria-hidden />
                Edit
              </button>
              {planned && (
                <>
                  <button type="button" className="btn" onClick={() => setOpen('cancel')}>
                    Cancel visit
                  </button>
                  <button type="button" className="btn primary" onClick={() => setOpen('done')}>
                    <CalendarCheck aria-hidden />
                    Mark done
                  </button>
                </>
              )}
              {!planned && !done && (
                <button
                  type="button"
                  className="btn"
                  onClick={() => void act('health.save_visit', { id, status: 'planned' })}
                >
                  Plan it again
                </button>
              )}
            </>
          )}
        </div>
      </div>
      {done && (v.summary || v.followUpOn) && (
        <section className="card pad stack">
          <SectionHead title="What the doctor said" />
          {v.summary && <p className="pre">{v.summary}</p>}
          {v.followUpOn && (
            <p className="meta">
              Follow up by {fullDate(v.followUpOn)}
              {v.task && (
                <>
                  {' · '}
                  <Link to={`/tasks/${v.task.id}`}>{v.task.completedAt ? 'Booked' : v.task.title}</Link>
                </>
              )}
            </p>
          )}
        </section>
      )}
      {planned && <PrepSheet id={id} />}
      {done && (
        <section className="stack">
          <SectionHead title="From this visit">
            {can && (
              <div className="row wrap">
                <button type="button" className="btn" onClick={() => setOpen('draw')}>
                  <FlaskConical aria-hidden />
                  Add draw
                </button>
                <button type="button" className="btn" onClick={() => setOpen('course')}>
                  <Pill aria-hidden />
                  Add prescription
                </button>
                <button type="button" className="btn" onClick={() => setOpen('vaccine')}>
                  <Syringe aria-hidden />
                  Add vaccine
                </button>
                <button type="button" className="btn" onClick={() => setOpen('upload')}>
                  <Upload aria-hidden />
                  Add summary or report
                </button>
              </div>
            )}
          </SectionHead>
          {v.tests.length + v.courses.length + v.vision.length === 0 ? (
            <p className="muted">Nothing recorded from it yet.</p>
          ) : (
            <div className="card list">
              {v.tests.map((t) => (
                <Link key={t.id} className="item" to={healthPath(`draws/${t.id}`, v.memberId)}>
                  <Tile icon={FlaskConical} />
                  <span className="grow">
                    <span className="title">{t.name ?? 'Lab draw'}</span>
                    <span className="meta">{fullDate(t.collectedOn)}</span>
                  </span>
                </Link>
              ))}
              {v.courses.map((c) => (
                <Link
                  key={c.id}
                  className="item"
                  to={healthPath(notVaccine(c) ? 'medications' : 'vaccines', v.memberId)}
                >
                  <Tile icon={notVaccine(c) ? Pill : Syringe} tint="plum" />
                  <span className="grow">
                    <span className="title">{c.medication}</span>
                    <span className="meta">
                      {[doseText(c), `${notVaccine(c) ? 'From ' : ''}${fullDate(c.startedOn)}`]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </span>
                </Link>
              ))}
              {v.vision.length > 0 && (
                <Link className="item" to={healthPath('eyes', v.memberId)}>
                  <Tile icon={IdCard} />
                  <span className="grow">
                    <span className="title">Eye prescription</span>
                    <span className="meta">
                      {v.vision.map((e) => (e.eye === 'right' ? 'Right' : 'Left')).join(' and ')}
                    </span>
                  </span>
                </Link>
              )}
            </div>
          )}
          {v.documents.length > 0 && <DocumentList docs={v.documents} can={can} />}
        </section>
      )}
      <NotesList notes={v.noteList} can={can} onAdd={() => setOpen('note')} />
      {can && (
        <button type="button" className="btn bad" onClick={() => setOpen('delete')}>
          <Trash2 aria-hidden />
          Delete this visit
        </button>
      )}
      {open === 'edit' && (
        <FormDialog
          title="Edit the visit"
          submit="Save"
          onClose={() => setOpen(null)}
          initial={v}
          fields={[
            ...visitFields({ ...providers, current: v.provider }),
            ...(done
              ? [
                  f('summary', 'What the doctor said', { type: 'textarea', max: 20_000 }),
                  half('followUpOn', 'Follow up by', { type: 'date' }),
                ]
              : []),
          ]}
          onSubmit={(x) => act('health.save_visit', { id, ...withDoctor(x) } as ActionInput<'health.save_visit'>)}
        />
      )}
      {open === 'done' && <DoneForm v={v} onClose={() => setOpen(null)} />}
      {open === 'cancel' && (
        <Confirm
          title="Cancel this visit?"
          action="Cancel visit"
          onClose={() => setOpen(null)}
          onConfirm={() => act('health.save_visit', { id, status: 'cancelled' })}
        >
          It comes off the calendar and stays in the list as cancelled.
        </Confirm>
      )}
      {open === 'delete' && (
        <Confirm
          title="Delete this visit?"
          action="Delete"
          onClose={() => setOpen(null)}
          onConfirm={async () => {
            await act('health.delete_visit', { id });
            void nav(healthPath('visits', v.memberId));
          }}
        >
          Draws, prescriptions and notes from it stay, no longer tied to it.
        </Confirm>
      )}
      {open === 'draw' && (
        <FormDialog
          title="Add a draw from this visit"
          submit="Save"
          onClose={() => setOpen(null)}
          initial={{ collectedOn: v.visitOn, sourceType: 'in_office' }}
          fields={testFields()}
          onSubmit={async (x) => {
            const t = await act('health.save_test', {
              memberId: v.memberId,
              visitId: id,
              orderingProviderId: v.providerId,
              ...x,
            } as ActionInput<'health.save_test'>);
            void nav(healthPath(`draws/${t.id}`, v.memberId));
          }}
        />
      )}
      {open === 'vaccine' && (
        <VaccineForm
          memberId={v.memberId}
          visit={{ id, on: v.visitOn, place: v.provider, visibility: v.visibility }}
          onClose={() => setOpen(null)}
        />
      )}
      {open === 'course' && <PrescriptionForm v={v} onClose={() => setOpen(null)} />}
      {open === 'upload' && <UploadForm memberId={v.memberId} visitId={id} onClose={() => setOpen(null)} />}
      {open === 'note' && <NoteForm memberId={v.memberId} target={{ visitId: id }} onClose={() => setOpen(null)} />}
    </div>
  );
}

/** Marking a visit done asks what the doctor said to each open question, and keeps each answer. */
function DoneForm({ v, onClose }: { v: VisitFull; onClose: () => void }) {
  const prep = useAction('health.prep_sheet', { id: v.id }),
    act = useAct();
  const questions = prep.data?.questions ?? [];
  return (
    <FormDialog
      title="Mark the visit done"
      intro={questions.length ? 'Write down the answers you got. Each closes its question.' : undefined}
      submit="Save"
      onClose={onClose}
      initial={{ summary: v.summary }}
      fields={[
        f('summary', 'What the doctor said', { type: 'textarea', max: 20_000 }),
        half('followUpOn', 'Follow up by', {
          type: 'date',
          help: 'Adds a task to book it, which only you and the person see.',
        }),
        ...questions.map((q) => f(`a_${q.id}`, q.title ?? q.body, { type: 'textarea', max: 20_000 })),
      ]}
      onSubmit={(x) =>
        act('health.complete_visit', {
          id: v.id,
          summary: String(x['summary'] ?? ''),
          ...(x['followUpOn'] ? { followUpOn: String(x['followUpOn']) } : {}),
          answers: questions
            .filter((q) => String(x[`a_${q.id}`] ?? '').trim())
            .map((q) => ({ questionId: q.id, answer: String(x[`a_${q.id}`]) })),
        })
      }
    />
  );
}

function PrescriptionForm({ v, onClose }: { v: VisitFull; onClose: () => void }) {
  const meds = useAction('health.list_medications', { memberId: v.memberId }),
    act = useAct();
  return (
    <FormDialog
      title="Add a prescription from this visit"
      submit="Save"
      onClose={onClose}
      initial={{ startedOn: v.visitOn }}
      fields={[
        f('medicationId', 'What', {
          type: 'pick',
          required: true,
          pick: { options: medicationChoices(meds.data?.medications ?? []) },
          help: 'A medication not in the list is added on Medications first.',
        }),
        half('startedOn', 'Starts', { type: 'date', required: true }),
        decimal('dailyDose', 'Amount a day'),
        half('doseUnit', 'Unit', { placeholder: 'mg', max: 20 }),
        half('frequency', 'How often', { placeholder: 'Twice a day', max: 120 }),
        half('expiresOn', 'Prescription good until', { type: 'date' }),
        f('indication', 'For', { max: 500 }),
      ]}
      onSubmit={(x) =>
        act('health.save_course', {
          memberId: v.memberId,
          visitId: v.id,
          prescriberId: v.providerId,
          prescribedOn: v.visitOn,
          ...numbers(x, ['dailyDose']),
        } as ActionInput<'health.save_course'>)
      }
    />
  );
}

/** On the person's Family page, which the reader can't see: never to be read as none. */
const HIDDEN = 'Not shown to you. Ask an adult.';

/** What to bring to a planned visit, ready to print. */
function PrepSheet({ id }: { id: string }) {
  const { data: p, error } = useAction('health.prep_sheet', { id });
  if (!p) return error ? <Problem error={error} /> : <Loading />;
  return (
    <section className="card pad stack report">
      <SectionHead
        title="Prep sheet"
        sub={
          p.since ? `Since the last visit, ${fullDate(p.since)}` : 'Everything on file, as there is no earlier visit'
        }
      >
        <button type="button" className="btn" onClick={print}>
          <Printer aria-hidden />
          Print
        </button>
      </SectionHead>
      <dl className="facts-grid">
        <div>
          <dt>Who</dt>
          <dd>
            {p.person.name}
            {p.person.birthDate && `, born ${fullDate(p.person.birthDate)}`}
          </dd>
        </div>
        <div>
          <dt>Why</dt>
          <dd>{p.visit.reason ?? label(VISIT_KINDS, p.visit.kind)}</dd>
        </div>
        <div>
          <dt>Allergies</dt>
          <dd>{p.person.familyHidden ? HIDDEN : p.person.allergies || 'None on file'}</dd>
        </div>
        <div>
          <dt>Conditions</dt>
          <dd>{p.conditions.map((c) => c.name).join(', ') || 'None on file'}</dd>
        </div>
      </dl>
      <h3>Questions to ask</h3>
      {p.questions.length ? (
        <ol className="report-list">
          {p.questions.map((q) => (
            <li key={q.id}>{q.title ? `${q.title}: ${q.body}` : q.body}</li>
          ))}
        </ol>
      ) : (
        <p className="muted">No open questions. Add them as notes, kind Question for the doctor.</p>
      )}
      <h3>Taking now</h3>
      <Meds courses={p.courses} />
      {p.symptoms.length > 0 && (
        <>
          <h3>Symptoms noted</h3>
          <ul className="report-list">
            {p.symptoms.map((s) => (
              <li key={s.id}>
                {fullDate(s.notedOn)}: {s.title ? `${s.title}. ` : ''}
                {s.body}
              </li>
            ))}
          </ul>
        </>
      )}
      <h3>Results</h3>
      <ResultsTable results={p.results} dated />
    </section>
  );
}

type Shaped = ActionOutput<'health.prep_sheet'>['results'][number];
function ResultsTable({ results, dated }: { results: Shaped[]; dated?: boolean }) {
  if (!results.length) return <p className="muted">None.</p>;
  return (
    <div className="table-wrap">
      <table className="adapt">
        <thead>
          <tr>
            <th>Marker</th>
            <th className="num">Result</th>
            {dated && <th>Date</th>}
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {results.map((r) => (
            <tr key={r.id}>
              <td className="lead">{r.biomarkerName}</td>
              <td className="num" data-label="Result">
                {valueText(r)}
              </td>
              {dated && <td data-label="Date">{fullDate(r.collectedOn)}</td>}
              <td data-label="Status">
                <StatusBadge status={r.status as ResultStatus} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
const Meds = ({ courses }: { courses: ActionOutput<'health.prep_sheet'>['courses'] }) =>
  courses.length ? (
    <ul className="report-list">
      {courses.map((c) => (
        <li key={c.id}>
          {c.medication}
          {doseText(c) && `: ${doseText(c)}`}
          {c.isAsNeeded && ', as needed'}
        </li>
      ))}
    </ul>
  ) : (
    <p className="muted">Nothing recorded.</p>
  );

// ── Reports ───────────────────────────────────────────────────────────────────────────

const REPORTS = [
  [
    'summary',
    'Health summary',
    'For a new doctor: conditions, allergies, medicines, care team, latest results',
    FileHeart,
  ],
  ['emergency', 'Emergency card', 'Wallet-sized, for a sitter or a trip: allergies, medicines and who to call', IdCard],
  ['vaccines', 'Vaccine record', 'Every vaccine with its date, for school and camp forms', Syringe],
] as const;

export function Reports({
  memberId,
  report,
  link,
}: {
  memberId: string;
  report: string | undefined;
  link: (t: string) => string;
}) {
  const shown = REPORTS.find(([k]) => k === report);
  if (!shown)
    return (
      <div className="card list">
        {REPORTS.map(([k, name, sub, icon]) => (
          <Link key={k} className="item" to={link(`reports/${k}`)}>
            <Tile icon={icon} />
            <span className="grow">
              <span className="title">{name}</span>
              <span className="meta">{sub}</span>
            </span>
          </Link>
        ))}
      </div>
    );
  return (
    <div className="stack lg">
      <div className="row between wrap no-print">
        <Back to={link('reports')}>Reports</Back>
        <button type="button" className="btn primary" onClick={print}>
          <Printer aria-hidden />
          Print or save as PDF
        </button>
      </div>
      {report === 'summary' && <Summary memberId={memberId} />}
      {report === 'emergency' && <EmergencyCard memberId={memberId} />}
      {report === 'vaccines' && <Vaccines memberId={memberId} />}
    </div>
  );
}

function Summary({ memberId }: { memberId: string }) {
  const { data: s, error } = useAction('health.report_summary', { memberId });
  if (!s) return error ? <Problem error={error} /> : <Loading />;
  return (
    <article className="card pad stack report">
      <div>
        <h2>Health summary: {s.person.name}</h2>
        <p className="meta">
          {[s.person.birthDate && `Born ${fullDate(s.person.birthDate)}`, `As of ${fullDate(s.today)}`]
            .filter(Boolean)
            .join(' · ')}
        </p>
      </div>
      <dl className="facts-grid">
        <div>
          <dt>Allergies</dt>
          <dd>{s.person.familyHidden ? HIDDEN : s.person.allergies || 'None on file'}</dd>
        </div>
        <div>
          <dt>Conditions</dt>
          <dd>
            {s.conditions.map((c) => `${c.name} (${label(CONDITION_STATUSES, c.status).toLowerCase()})`).join(', ') ||
              'None on file'}
          </dd>
        </div>
      </dl>
      <h3>Medicines and supplements</h3>
      <Meds courses={s.courses} />
      <h3>Care team</h3>
      {s.careTeam.length ? (
        <ul className="report-list">
          {s.careTeam.map((t) => (
            <li key={t.id}>
              {label(CARE_ROLES, t.role)}: {t.provider}
              {t.phone && `, ${t.phone}`}
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">Nobody on file.</p>
      )}
      <h3>Latest results</h3>
      <ResultsTable results={s.results} dated />
      <h3>Recent visits</h3>
      {s.visits.length ? (
        <ul className="report-list">
          {s.visits.map((v) => (
            <li key={v.id}>
              {fullDate(v.visitOn)}: {visitTitle(v)}
              {v.reason && `, ${v.reason}`}
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">None on file.</p>
      )}
    </article>
  );
}

function EmergencyCard({ memberId }: { memberId: string }) {
  const { data: c, error } = useAction('health.emergency_card', { memberId });
  if (!c) return error ? <Problem error={error} /> : <Loading />;
  return (
    <article className="card pad stack wallet-card">
      <div className="row">
        <Tile icon={UserRound} tint="rose" />
        <div>
          <h2>{c.person.name}</h2>
          {c.person.birthDate && <p className="meta">Born {fullDate(c.person.birthDate)}</p>}
        </div>
      </div>
      <dl className="facts">
        <div>
          <dt>Allergies</dt>
          <dd className="strong">{c.person.familyHidden ? HIDDEN : c.person.allergies || 'None known'}</dd>
        </div>
        <div>
          <dt>Conditions</dt>
          <dd>{c.conditions.map((x) => x.name).join(', ') || 'None known'}</dd>
        </div>
        <div>
          <dt>Medicines</dt>
          <dd>{c.courses.map((x) => `${x.medication}${doseText(x) ? ` ${doseText(x)}` : ''}`).join('; ') || 'None'}</dd>
        </div>
        <div>
          <dt>Doctor</dt>
          <dd>{c.doctor ? [c.doctor.name, c.doctor.phone].filter(Boolean).join(', ') : 'None on file'}</dd>
        </div>
        <div>
          <dt>In an emergency, call</dt>
          <dd>{c.person.familyHidden ? HIDDEN : c.person.emergencyContact || 'None on file'}</dd>
        </div>
      </dl>
    </article>
  );
}

function Vaccines({ memberId }: { memberId: string }) {
  const { data: r, error } = useAction('health.vaccine_record', { memberId });
  if (!r) return error ? <Problem error={error} /> : <Loading />;
  return (
    <article className="card pad stack report">
      <div>
        <h2>Vaccine record: {r.person.name}</h2>
        {r.person.birthDate && <p className="meta">Born {fullDate(r.person.birthDate)}</p>}
      </div>
      {r.doses.length ? (
        <div className="table-wrap">
          <table className="adapt">
            <thead>
              <tr>
                <th>Vaccine</th>
                <th>Date</th>
                <th>Dose</th>
                <th>Given by</th>
              </tr>
            </thead>
            <tbody>
              {r.doses.map((d) => (
                <tr key={d.id}>
                  <td className="lead">{d.vaccine}</td>
                  <td data-label="Date">{fullDate(d.startedOn)}</td>
                  <td data-label="Dose">{doseText({ ...d, dailyDose: null })}</td>
                  <td data-label="Given by">{d.provider ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <Empty icon={ClipboardList} title="No vaccines recorded">
          Add each on the Vaccines tab.
        </Empty>
      )}
      <p className="meta">{plural(r.doses.length, 'dose')} on file.</p>
    </article>
  );
}
