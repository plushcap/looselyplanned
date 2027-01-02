import type { ActionInput, ActionOutput } from '@lp/server/api';
import { INSURANCE_KINDS } from '@lp/shared';
import { Pencil, Plus, ShieldPlus, Trash2 } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { changed } from '../lib/changed.ts';
import { errorText, queryClient, send, useAct, useAction } from '../lib/api.ts';
import { fullDate, listed, money } from '../lib/format.ts';
import { contactLine, label, opts } from '../lib/health.ts';
import {
  Badge,
  Confirm,
  FormDialog,
  Loading,
  Modal,
  Problem,
  SectionHead,
  Tile,
  fileHref,
  toast,
  type FieldSpec,
  type Values,
} from '../ui.tsx';

type Card = ActionOutput<'health.list_insurance'>[number];
type Side = 'front' | 'back';
const SIDES = [
  ['front', 'Front'],
  ['back', 'Back'],
] as const;
const photoOf = (c: Card, side: Side) => (side === 'front' ? c.frontDocumentId : c.backDocumentId);

type Amount = {
  [K in keyof Card]-?: K extends `${string}Cents` ? K : never;
}[keyof Card];
const VISIT_COSTS: [Amount, string][] = [
  ['primaryCareCents', 'Primary care'],
  ['preventiveCents', 'Preventive care'],
  ['mentalHealthCents', 'Mental health'],
  ['specialistCents', 'Specialist'],
  ['urgentCareCents', 'Urgent care'],
  ['emergencyCents', 'Emergency room'],
];
/** What a year can cost: each limit in the plan's network, and out of it. */
const LIMITS: [Amount, Amount, string][] = [
  ['deductibleIndividualInCents', 'deductibleIndividualOutCents', 'Deductible, individual'],
  ['deductibleFamilyInCents', 'deductibleFamilyOutCents', 'Deductible, family'],
  ['outOfPocketIndividualInCents', 'outOfPocketIndividualOutCents', 'Out-of-pocket max, individual'],
  ['outOfPocketFamilyInCents', 'outOfPocketFamilyOutCents', 'Out-of-pocket max, family'],
];

/** Who is on a plan: to somebody with two cards on one, the other is theirs. */
const names = (people: { id: string; name: string }[], of?: string) =>
  listed(people.map((p) => (p.id === of ? 'another card of theirs' : p.name)));
/** A card that has to stop sharing its plan: it gets one of its own, which starts as a copy. */
const APART = 'apart';

/** A person's insurance cards, on Healthcare's Insurance tab. */
export function Insurance({ memberId, can }: { memberId: string; can: boolean }) {
  const { data, error } = useAction('health.list_insurance', { memberId }),
    act = useAct(),
    [open, setOpen] = useState<'new' | Card | null>(null),
    [removing, setRemoving] = useState<Card | null>(null);
  return (
    <section className="stack" aria-label="Insurance">
      <SectionHead title="Insurance">
        {can && (
          <button type="button" className="btn" onClick={() => setOpen('new')}>
            <Plus aria-hidden />
            Add insurance card
          </button>
        )}
      </SectionHead>
      {error && <Problem error={error} />}
      {!data ? (
        !error && <Loading />
      ) : data.length ? (
        data.map((c) => (
          <CardView key={c.id} c={c} can={can} onEdit={() => setOpen(c)} onDelete={() => setRemoving(c)} />
        ))
      ) : (
        <p className="muted">No insurance cards yet.</p>
      )}
      {open && (
        <InsuranceForm memberId={memberId} edit={open === 'new' ? undefined : open} onClose={() => setOpen(null)} />
      )}
      {removing && (
        <Confirm
          title={`Delete the ${removing.insurer} card?`}
          action="Delete"
          onClose={() => setRemoving(null)}
          onConfirm={() => act('health.delete_insurance', { id: removing.id })}
        >
          Its photos are deleted too.
          {removing.alsoOn.length > 0 && ` The plan stays, for ${names(removing.alsoOn, memberId)}.`}
        </Confirm>
      )}
    </section>
  );
}

const Facts = ({ title, facts }: { title: string; facts: [string, ReactNode, boolean?][] }) => {
  const known = facts.filter(([, v]) => v !== null && v !== '');
  return known.length ? (
    <div className="stack sm">
      <h4 className="overline">{title}</h4>
      <dl className="facts-grid tight">
        {known.map(([k, v, mono]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd className={mono ? 'mono' : undefined}>{v}</dd>
          </div>
        ))}
      </dl>
    </div>
  ) : null;
};

function CardView({ c, can, onEdit, onDelete }: { c: Card; can: boolean; onEdit: () => void; onDelete: () => void }) {
  const photos = SIDES.filter(([side]) => photoOf(c, side)),
    limits = LIMITS.filter(([inside, outside]) => c[inside] !== null || c[outside] !== null),
    lines = c.contactLines.split('\n').filter((l) => l.trim());
  return (
    <article className="card pad stack lg" aria-label={`${c.insurer} card`}>
      <div className="row between wrap">
        <div className="row">
          <Tile icon={ShieldPlus} />
          <div>
            <h3>{c.insurer}</h3>
            <p className="meta">{[c.planName, c.groupName].filter(Boolean).join(' · ')}</p>
            {c.alsoOn.length > 0 && <p className="meta">Also on this plan: {names(c.alsoOn, c.memberId)}</p>}
          </div>
        </div>
        <div className="row">
          <Badge>{label(INSURANCE_KINDS, c.kind)}</Badge>
          {can && (
            <>
              <button type="button" className="icon-btn" aria-label={`Edit the ${c.insurer} card`} onClick={onEdit}>
                <Pencil aria-hidden />
              </button>
              <button type="button" className="icon-btn" aria-label={`Delete the ${c.insurer} card`} onClick={onDelete}>
                <Trash2 aria-hidden />
              </button>
            </>
          )}
        </div>
      </div>
      {photos.length > 0 && (
        <div className="card-photos">
          {photos.map(([side, name]) => (
            <a key={side} href={fileHref(photoOf(c, side)!)} target="_blank" rel="noreferrer">
              <img src={fileHref(photoOf(c, side)!)} alt={`${name} of the ${c.insurer} card`} />
              <span className="meta">{name}</span>
            </a>
          ))}
        </div>
      )}
      <Facts
        title="Member"
        facts={[
          ['Member', c.memberName],
          ['Prefix', c.memberPrefix, true],
          ['Member number', c.memberNumber ?? null, true],
          ['Suffix', c.memberSuffix, true],
          ['Group number', c.groupNumber, true],
          ['Plan code', c.planCode, true],
          ['Network', c.network],
        ]}
      />
      <Facts
        title="Pharmacy"
        facts={[
          ['Rx group', c.rxGroup, true],
          ['Rx BIN', c.rxBin, true],
          ['Rx PCN', c.rxPcn, true],
        ]}
      />
      <Facts
        title="What a visit costs"
        facts={VISIT_COSTS.map(([k, name]) => [name, c[k] === null ? null : money(c[k])])}
      />
      {limits.length > 0 && (
        <div className="table-wrap">
          <table className="adapt">
            <thead>
              <tr>
                <th scope="col">Each year</th>
                <th scope="col">In network</th>
                <th scope="col">Out of network</th>
              </tr>
            </thead>
            <tbody>
              {limits.map(([inside, outside, name]) => (
                <tr key={name}>
                  <td data-label="" className="strong">
                    {name}
                  </td>
                  {(
                    [
                      [inside, 'In network'],
                      [outside, 'Out of network'],
                    ] as const
                  ).map(([k, where]) => (
                    <td key={k} data-label={where}>
                      {c[k] === null ? 'Not given' : money(c[k])}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {lines.length > 0 && (
        <div className="stack sm">
          <h4 className="overline">Who to call</h4>
          <dl className="kv">
            {lines.map((l, n) => {
              const { name, value, href } = contactLine(l);
              return (
                <div key={n}>
                  <dt>{name}</dt>
                  <dd>
                    {href ? (
                      <a
                        className="link"
                        href={href}
                        {...(href.startsWith('https:') ? { target: '_blank', rel: 'noreferrer' } : {})}
                      >
                        {value}
                      </a>
                    ) : (
                      value
                    )}
                  </dd>
                </div>
              );
            })}
          </dl>
        </div>
      )}
      <Facts
        title="Also on the card"
        facts={[
          ['Claims address', c.claimsAddress && <span className="pre">{c.claimsAddress}</span>],
          ['Printed', c.printedOn && fullDate(c.printedOn)],
          ['Expires', c.expiresOn && fullDate(c.expiresOn)],
          ['Notes', c.notes && <span className="pre">{c.notes}</span>],
        ]}
      />
    </article>
  );
}

const f = (name: string, text: string, more: Partial<FieldSpec> = {}): FieldSpec => ({
  name,
  label: text,
  max: 200,
  half: true,
  ...more,
});
const cost = (name: string, text: string, more: Partial<FieldSpec> = {}) =>
  f(name, text, { type: 'money', max: 20, ...more });
export function InsuranceForm({
  memberId,
  edit,
  onClose,
}: {
  memberId: string;
  edit?: Card | undefined;
  onClose: () => void;
}) {
  const act = useAct(),
    { data: plans, error } = useAction('health.list_insurance_plans', {});
  if (!plans)
    return (
      <Modal title="Insurance card" onClose={onClose}>
        {error ? <Problem error={error} /> : <Loading />}
      </Modal>
    );
  // What is the plan's is asked only where it is this card's to say: on a new plan, or on the one it is on already.
  const others = plans.filter((p) => p.id !== edit?.planId),
    shared = edit?.alsoOn ?? [],
    onPlan = (v: Values) => !v['plan'] || v['plan'] === APART,
    plan = (fields: FieldSpec[]): FieldSpec[] => fields.map((x) => ({ ...x, when: onPlan }));
  const fields: FieldSpec[] = [
    ...(others.length || shared.length
      ? [
          f('plan', 'Plan', {
            type: 'select',
            half: false,
            options: [
              ['', edit ? `This one${shared.length ? `, with ${names(shared, memberId)}` : ''}` : 'A new plan'],
              ...(shared.length ? [[APART, 'One of its own, starting as a copy'] as const] : []),
              ...others.map(
                (p) =>
                  [
                    p.id,
                    `${[p.insurer, p.planName, p.groupName].filter(Boolean).join(' · ')} (${names(p.people)})`,
                  ] as const,
              ),
            ],
            help: shared.length
              ? `What you change about the plan changes for ${names(shared, memberId)} too.`
              : 'A plan is entered once, for everyone on it.',
          }),
        ]
      : []),
    ...plan([
      f('insurer', 'Insurance company', { required: true, half: false }),
      f('kind', 'Covers', { type: 'select', options: opts(INSURANCE_KINDS) }),
      f('planName', 'Plan name'),
      f('groupName', 'Employer or group'),
      f('network', 'Network'),
    ]),
    ...SIDES.flatMap(([side, name], n): FieldSpec[] => {
      const has = !!edit && !!photoOf(edit, side);
      return [
        f(side, has ? `Replace the ${side} photo` : `${name} of the card`, {
          type: 'file',
          accept: 'image/jpeg,image/png,image/webp',
          ...(n ? {} : { section: 'Photos' }),
        }),
        ...(has ? [f(`${side}Gone`, `Remove the ${side} photo`, { type: 'check', when: (v) => !v[side] })] : []),
      ];
    }),
    f('memberName', 'Name on the card', { section: 'Member', half: false }),
    f('memberPrefix', 'Prefix', { max: 20 }),
    f('memberNumber', 'Member number', { max: 60, help: 'Encrypted. Agents can never see it.' }),
    f('memberSuffix', 'Suffix', { max: 20 }),
    f('printedOn', 'Printed on', { type: 'date' }),
    f('expiresOn', 'Expires', { type: 'date' }),
    ...plan([
      f('groupNumber', 'Group number', { section: 'The plan', max: 60 }),
      f('planCode', 'Plan code', { max: 60, help: 'Such as the BCBS number.' }),
      f('rxGroup', 'Rx group', { section: 'Pharmacy', max: 60 }),
      f('rxBin', 'Rx BIN', { max: 60 }),
      f('rxPcn', 'Rx PCN', { max: 60 }),
      ...VISIT_COSTS.map(([k, name], n) => cost(k, name, n ? {} : { section: 'What a visit costs' })),
      ...LIMITS.flatMap(([inside, outside, name], n) => [
        cost(inside, `${name}, in network`, n ? {} : { section: 'Each year' }),
        cost(outside, `${name}, out of network`),
      ]),
      f('contactLines', 'Phone numbers and websites', {
        section: 'Back of the card',
        type: 'textarea',
        half: false,
        max: 4000,
        placeholder: 'Customer service: 800-555-0100',
        help: 'One on each line, with its name first.',
      }),
      f('claimsAddress', 'Claims address', { type: 'textarea', half: false, max: 500 }),
      f('notes', 'Notes', { type: 'textarea', half: false, max: 10_000 }),
    ]),
  ];
  return (
    <FormDialog
      title={edit ? `Edit the ${edit.insurer} card` : 'Add an insurance card'}
      submit={edit ? 'Save' : 'Add card'}
      onClose={onClose}
      initial={edit ?? {}}
      fields={fields}
      onSubmit={async ({ front, back, frontGone, backGone, plan: on, ...v }: Values) => {
        const { id } = await act('health.save_insurance', {
          ...(edit ? { id: edit.id } : { memberId }),
          ...(on ? { planId: on === APART ? null : on } : {}),
          // The plan is others' too: only what was changed is sent, so a form left open never undoes what they did.
          ...(edit ? changed(edit, v) : v),
        } as ActionInput<'health.save_insurance'>);
        // The card itself is saved by now: a photo that fails can be added again from Edit.
        for (const [side, file, gone] of [
          ['front', front, frontGone],
          ['back', back, backGone],
        ] as [Side, File | null, boolean | undefined][])
          try {
            if (file)
              await send(
                'POST',
                `/insurance-cards/${id}/${side}?${new URLSearchParams({ name: `Insurance card ${side}${/\.\w+$/.exec(file.name)?.[0] ?? ''}`.slice(0, 200) })}`,
                { raw: file },
              );
            else if (gone && edit) await act('documents.delete', { id: photoOf(edit, side)! });
          } catch (e) {
            toast(`The card is saved, but not its ${side} photo: ${errorText(e)}`, { bad: true });
          }
        await queryClient.invalidateQueries();
      }}
    />
  );
}
