import { Package, Pencil, Plus, Trash2 } from 'lucide-react';
import { Fragment, useState } from 'react';
import { DeleteKind, PartForm, RenameKind, Shelf, StoreLinks } from '../kept.tsx';
import type { Car, Part } from '../lib/autos.ts';
import { Badge, Empty, SectionHead } from '../ui.tsx';

export function Parts({ c, can }: { c: Car; can: boolean }) {
  const of = { type: 'auto' as const, id: c.id, kinds: c.kinds },
    [open, setOpen] = useState<{ part?: Part; kindId?: string } | null>(null),
    [kind, setKind] = useState<{ id: string; name: string; rename: boolean } | null>(null);
  return (
    <>
      <SectionHead title="Parts" sub="What fits, how many are on the shelf, and where to buy more">
        {can && (
          <button type="button" className="btn" onClick={() => setOpen({})}>
            <Plus aria-hidden />
            Add a part
          </button>
        )}
      </SectionHead>
      {c.kinds.length === 0 ? (
        <div className="card">
          <Empty icon={Package} title="No parts yet">
            Add the filters, oil and blades that fit, each with links to where you buy it.
          </Empty>
        </div>
      ) : (
        <div className="card clip">
          <div className="table-wrap">
            <table className="adapt autos parts">
              <thead>
                <tr>
                  <th>Part</th>
                  <th>Part number</th>
                  <th>On the shelf</th>
                  <th>Where to buy</th>
                  {can && (
                    <th>
                      <span className="sr">Change</span>
                    </th>
                  )}
                </tr>
              </thead>
              <tbody>
                {c.kinds.map((k) => (
                  <Fragment key={k.id}>
                    <tr className="kind">
                      <td data-label="" className="lead" colSpan={can ? 5 : 4}>
                        <span className="row between">
                          <h3>{k.name}</h3>
                          {can && (
                            <span className="row">
                              <button
                                type="button"
                                className="icon-btn"
                                aria-label={`Add another ${k.name}`}
                                title={`Add another ${k.name}`}
                                onClick={() => setOpen({ kindId: k.id })}
                              >
                                <Plus aria-hidden />
                              </button>
                              <button
                                type="button"
                                className="icon-btn"
                                aria-label={`Rename ${k.name}`}
                                title={`Rename ${k.name}`}
                                onClick={() => setKind({ ...k, rename: true })}
                              >
                                <Pencil aria-hidden />
                              </button>
                              <button
                                type="button"
                                className="icon-btn"
                                aria-label={`Delete ${k.name}`}
                                title={`Delete ${k.name}`}
                                onClick={() => setKind({ ...k, rename: false })}
                              >
                                <Trash2 aria-hidden />
                              </button>
                            </span>
                          )}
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
                          {p.stores.length ? (
                            <StoreLinks stores={p.stores} />
                          ) : (
                            <span className="muted">No links yet</span>
                          )}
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
              </tbody>
            </table>
          </div>
        </div>
      )}
      {open && <PartForm of={of} {...open} onClose={() => setOpen(null)} />}
      {kind?.rename && <RenameKind of={of} kind={kind} onClose={() => setKind(null)} />}
      {kind && !kind.rename && <DeleteKind of={of} kind={kind} onClose={() => setKind(null)} />}
    </>
  );
}
