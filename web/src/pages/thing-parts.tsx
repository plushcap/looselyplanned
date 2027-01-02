import { Package } from 'lucide-react';
import { Fragment, useState } from 'react';
import { AddButton, KindButtons, None, PartForm, Rows, Shelf, StoreLinks } from '../kept.tsx';
import type { Part, Thing } from '../lib/things.ts';
import { Badge, SectionHead } from '../ui.tsx';

/** The Parts tab of a car or of other stuff. What is in a house keeps its parts on the house's shelf. */
export function Parts({ c, can }: { c: Thing; can: boolean }) {
  const [open, setOpen] = useState<{ part?: Part; kindId?: string } | null>(null);
  return (
    <>
      <SectionHead
        title="Parts"
        sub={
          c.homeId
            ? 'What fits, how many the house has, and where to buy more'
            : 'What fits, how many are on the shelf, and where to buy more'
        }
      >
        {can && <AddButton onClick={() => setOpen({})}>Add a part</AddButton>}
      </SectionHead>
      {c.kinds.length === 0 ? (
        <None icon={Package} title="No parts yet">
          Add what it takes, such as filters and blades, each with links to where you buy it.
        </None>
      ) : (
        <Rows
          className="parts"
          of={['Part', 'Part number', 'On the shelf', 'Where to buy', ...(can ? ['~Change'] : [])]}
        >
          {c.kinds.map((k) => (
            <Fragment key={k.id}>
              <tr className="kind">
                <td data-label="" className="lead" colSpan={can ? 5 : 4}>
                  <span className="row between">
                    <h3>{k.name}</h3>
                    {can && <KindButtons of={c} kind={k} add="Add another" onAdd={() => setOpen({ kindId: k.id })} />}
                  </span>
                </td>
              </tr>
              {k.parts.map((p) => (
                <tr key={p.id}>
                  <td data-label="" className="lead">
                    <span className="row wrap">
                      <span className="title">{p.name}</span>
                      {p.isUsual && k.parts.length > 1 && <Badge tint="plum">The usual</Badge>}
                    </span>
                    {p.notes && <span className="meta">{p.notes}</span>}
                  </td>
                  <td data-label="Part number">
                    <span className={p.partNo ? 'mono' : 'muted'}>{p.partNo || 'Not added'}</span>
                  </td>
                  <td data-label="On the shelf">
                    <Shelf n={p.onHand} />
                  </td>
                  <td data-label="">
                    {p.stores.length ? <StoreLinks stores={p.stores} /> : <span className="muted">No links yet</span>}
                  </td>
                  {can && (
                    <td data-label="">
                      <button
                        type="button"
                        className="link"
                        aria-label={`Edit ${p.name}`}
                        onClick={() => setOpen({ part: p, kindId: k.id })}
                      >
                        Edit
                      </button>
                    </td>
                  )}
                </tr>
              ))}
              {k.parts.length === 0 && (
                <tr>
                  <td data-label="" className="lead muted" colSpan={can ? 5 : 4}>
                    None added yet.
                  </td>
                </tr>
              )}
            </Fragment>
          ))}
        </Rows>
      )}
      {open && <PartForm of={c} {...open} onClose={() => setOpen(null)} />}
    </>
  );
}
