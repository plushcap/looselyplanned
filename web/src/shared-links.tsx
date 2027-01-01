import { withScheme } from '@lp/shared';
import { CirclePlay, Link2, Pencil, Plus, Share2, X } from 'lucide-react';
import { useState } from 'react';
import { refresh } from './lib/api.ts';
import { isVideo, siteOf } from './lib/autos.ts';
import { plural } from './lib/format.ts';
import { LinkPicker } from './pages/tasks.tsx';
import { FindWindow } from './picker.tsx';
import { Chip, Empty, FormDialog, SectionHead, toast } from './ui.tsx';

// A prototype for the mock-up: the page is real, the actions it calls (links.*) are made up.
type Ref = { type: 'project' | 'purchase'; id: string; name: string };
export interface Shared {
  id: string;
  title: string;
  url: string;
  on: Ref[];
}
const tell = async (name: string, body: unknown) => {
  const r = await fetch(`/api/actions/${name}`, { method: 'POST', body: JSON.stringify(body) });
  await refresh();
  return r.json() as Promise<Shared[]>;
};
/** The Links tab of anything: videos and pages, each kept once however many things it is on. */
export function SharedLinks({ of, links, can }: { of: Ref; links: Shared[]; can: boolean }) {
  const [open, setOpen] = useState<'new' | 'find' | { edit: Shared } | { add: Shared } | null>(null),
    [all, setAll] = useState<Shared[]>([]),
    others = (l: Shared) => l.on.filter((x) => x.id !== of.id),
    edit = open && typeof open === 'object' && 'edit' in open ? open.edit : null,
    adding = open && typeof open === 'object' && 'add' in open ? open.add : null,
    find = () => void tell('links.list', {}).then((x) => (setAll(x), setOpen('find')));
  return (
    <div className="stack">
      <SectionHead title="Links" sub="Videos and pages worth keeping. One link can be on several things">
        {can && (
          <span className="row wrap">
            <button type="button" className="btn" onClick={find}>
              <Link2 aria-hidden />
              Use a saved link
            </button>
            <button type="button" className="btn" onClick={() => setOpen('new')}>
              <Plus aria-hidden />
              Add a link
            </button>
          </span>
        )}
      </SectionHead>
      {links.length ? (
        <div className="card clip">
          <div className="table-wrap">
            <table className="adapt autos">
              <thead>
                <tr>
                  <th>Link</th>
                  <th>Also on</th>
                  {can && (
                    <th>
                      <span className="sr">Change</span>
                    </th>
                  )}
                </tr>
              </thead>
              <tbody>
                {links.map((l) => {
                  const name = l.title || siteOf(l.url),
                    Icon = isVideo(l.url) ? CirclePlay : Link2;
                  return (
                    <tr key={l.id}>
                      <td data-label="" className="lead">
                        <span className="row">
                          <Icon aria-hidden className="muted" />
                          <span>
                            <a className="title" href={l.url} target="_blank" rel="noreferrer">
                              {name}
                            </a>
                            <span className="meta">{siteOf(l.url)}</span>
                          </span>
                        </span>
                      </td>
                      <td data-label="Also on">
                        {others(l).length ? (
                          <span className="chips">
                            {others(l).map((x) => (
                              <Chip key={x.id} link={x} />
                            ))}
                          </span>
                        ) : (
                          <span className="muted">Only here</span>
                        )}
                      </td>
                      {can && (
                        <td data-label="" className="end">
                          <span className="row" style={{ justifyContent: 'flex-end' }}>
                            {(
                              [
                                ['Put on something else', Share2, () => setOpen({ add: l })],
                                ['Edit', Pencil, () => setOpen({ edit: l })],
                                [
                                  'Take off here',
                                  X,
                                  () =>
                                    void tell('links.take_off', { id: l.id, from: of.id }).then(() =>
                                      toast(
                                        others(l).length ? `Taken off. Still on ${others(l)[0]!.name}` : 'Link removed',
                                      ),
                                    ),
                                ],
                              ] as const
                            ).map(([what, I, go]) => (
                              <button
                                key={what}
                                type="button"
                                className="icon-btn"
                                title={what}
                                aria-label={`${what}: ${name}`}
                                onClick={go}
                              >
                                <I aria-hidden />
                              </button>
                            ))}
                          </span>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <div className="card">
          <Empty icon={Link2} title="No links yet">
            Add a video or a page that shows how it’s done.
          </Empty>
        </div>
      )}
      {(open === 'new' || edit) && (
        <FormDialog
          narrow
          title={edit ? 'Edit link' : 'Add a link'}
          submit={edit ? 'Save' : 'Add link'}
          onClose={() => setOpen(null)}
          initial={edit ?? {}}
          intro={
            edit &&
            others(edit).length > 0 &&
            `It changes on ${others(edit)
              .map((x) => x.name)
              .join(' and ')} too.`
          }
          fields={[
            { name: 'url', label: 'Link', required: true, max: 2000, placeholder: 'https://www.youtube.com/watch?v=…' },
            { name: 'title', label: 'What it is', max: 200, placeholder: 'How it’s done, start to finish' },
          ]}
          onSubmit={(v) =>
            tell('links.save', {
              id: edit?.id,
              on: of,
              title: String(v['title'] ?? '').trim(),
              url: withScheme(String(v['url'])),
            })
          }
        />
      )}
      {open === 'find' && (
        <FindWindow
          title="Use a saved link"
          options={all
            .filter((l) => !l.on.some((x) => x.id === of.id))
            .map((l) => ({
              id: l.id,
              name: l.title || siteOf(l.url),
              meta: `${siteOf(l.url)} · on ${l.on.length > 1 ? plural(l.on.length, 'thing') : l.on[0]!.name}`,
            }))}
          onClose={() => setOpen(null)}
          onPick={(c) => void tell('links.put_on', { id: c.id, on: of }).then(() => setOpen(null))}
        />
      )}
      {adding && (
        <LinkPicker
          types={['project', 'purchase']}
          onClose={() => setOpen(null)}
          onPick={(to) => tell('links.put_on', { id: adding.id, on: to })}
        />
      )}
    </div>
  );
}
