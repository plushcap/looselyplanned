import type { ActionInput, ActionOutput } from '@lp/server/api';
import { Pencil, Plus, Printer, Syringe, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { useAct, useAction, useMe } from '../lib/api.ts';
import { findContacts } from '../lib/choices.ts';
import { fullDate } from '../lib/format.ts';
import { Badge, Confirm, Empty, FormDialog, Loading, Problem, SectionHead, Tile } from '../ui.tsx';
import { VISIBILITY, f, half, notVaccine } from './health.tsx';

type Dose = ActionOutput<'health.list_vaccines'>[number];

/** The Vaccines tab: what a person was given, where and on which day. */
export function Vaccines({ memberId, can, link }: { memberId: string; can: boolean; link: (t: string) => string }) {
  const { data, error } = useAction('health.list_vaccines', { memberId }),
    act = useAct(),
    [open, setOpen] = useState<'new' | Dose | null>(null),
    [removing, setRemoving] = useState<Dose | null>(null);
  if (!data) return error ? <Problem error={error} /> : <Loading />;
  return (
    <div className="stack lg">
      <SectionHead title="Vaccines" sub="Each one given: what, where and the day">
        <div className="row wrap">
          {data.some((d) => d.given) && (
            <Link className="btn" to={link('reports/vaccines')}>
              <Printer aria-hidden />
              Vaccine record
            </Link>
          )}
          {can && (
            <button type="button" className="btn primary" onClick={() => setOpen('new')}>
              <Plus aria-hidden />
              Add vaccine
            </button>
          )}
        </div>
      </SectionHead>
      {data.length ? (
        <div className="card list">
          {data.map((d) => (
            <div key={d.id}>
              <Tile icon={Syringe} tint={d.given ? 'plum' : 'quiet'} />
              <span className="grow">
                <span className="title">{d.vaccine}</span>
                <span className="meta">{[fullDate(d.givenOn), d.organization].filter(Boolean).join(' · ')}</span>
                {d.notes && <span className="meta pre">{d.notes}</span>}
              </span>
              {!d.given && <Badge>Planned</Badge>}
              {can && (
                <span className="row">
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`Edit ${d.vaccine}, ${fullDate(d.givenOn)}`}
                    onClick={() => setOpen(d)}
                  >
                    <Pencil aria-hidden />
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`Delete ${d.vaccine}, ${fullDate(d.givenOn)}`}
                    onClick={() => setRemoving(d)}
                  >
                    <Trash2 aria-hidden />
                  </button>
                </span>
              )}
            </div>
          ))}
        </div>
      ) : (
        <Empty icon={Syringe} title="No vaccines yet">
          {can ? 'Add each one with where and when it was given.' : null}
        </Empty>
      )}
      {open && (
        <VaccineForm memberId={memberId} edit={open === 'new' ? undefined : open} onClose={() => setOpen(null)} />
      )}
      {removing && (
        <Confirm
          title={`Delete ${removing.vaccine}?`}
          action="Delete"
          onClose={() => setRemoving(null)}
          onConfirm={() => act('health.delete_course', { id: removing.id })}
        >
          The one from {fullDate(removing.givenOn)} comes off this person’s vaccine record.
        </Confirm>
      )}
    </div>
  );
}

/** Record a vaccine, from its tab or from the visit where it was given, or change one. */
export function VaccineForm({
  memberId,
  edit,
  visit,
  onClose,
}: {
  memberId: string;
  edit?: Dose | undefined;
  visit?: { id: string; on: string; place: string | null; visibility: string };
  onClose: () => void;
}) {
  const act = useAct(),
    me = useMe(),
    known = useAction('health.list_medications', { memberId }).data?.medications ?? [],
    providers = useAction('health.list_providers', {}).data ?? [];
  // Both are kept by name, so what is chosen is the name.
  const byName = (names: string[]) =>
    [...new Set(names)].toSorted((a, b) => a.localeCompare(b)).map((name) => ({ id: name, name }));
  return (
    <FormDialog
      title={edit ? `Edit ${edit.vaccine}` : 'Add a vaccine'}
      submit={edit ? 'Save' : 'Add vaccine'}
      onClose={onClose}
      initial={edit ?? { givenOn: visit?.on ?? me.today, organization: visit?.place, visibility: visit?.visibility }}
      fields={[
        f('vaccine', 'What', {
          type: 'pick',
          required: true,
          pick: { free: true, options: byName(known.filter((m) => !notVaccine(m)).map((m) => m.name)) },
        }),
        f('organization', 'Where', {
          // One recorded before without a place can still be changed.
          type: 'pick',
          required: !edit || !!edit.organization,
          help: 'A pharmacy, clinic or practice. A new place is added to shared Contacts.',
          pick: {
            free: true,
            none: edit && !edit.organization ? 'Not known' : undefined,
            options: byName(providers.filter((p) => p.kind !== 'self' && p.kind !== 'device').map((p) => p.name)),
            find:
              me.access.shared_contacts === 'none'
                ? undefined
                : findContacts({ view: 'shared', kind: 'organization' }, (c) => ({ ...c, id: c.name })),
          },
        }),
        half('givenOn', 'Date', { type: 'date', required: true }),
        half('visibility', 'Who sees it', {
          type: 'select',
          options: VISIBILITY,
          help: 'One kept private uses only vaccines and places already known, since those lists are shared.',
        }),
        f('notes', 'Notes', { type: 'textarea', max: 10_000, placeholder: 'Dose, lot number or a reaction' }),
      ]}
      onSubmit={(v) =>
        act('health.save_vaccine', {
          ...(edit ? { id: edit.id } : { memberId, ...(visit && { visitId: visit.id }) }),
          ...v,
          organization: v['organization'] || undefined,
        } as ActionInput<'health.save_vaccine'>)
      }
    />
  );
}
