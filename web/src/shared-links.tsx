import type { ActionOutput, Chip as Place } from '@lp/server/api';
import { withScheme } from '@lp/shared';
import { CirclePlay, Link2, Pencil, Plus, Share2, X } from 'lucide-react';
import { useState } from 'react';
import { useAct, useDo, useMe, type SignedIn } from './lib/api.ts';
import { isVideo, linkName, siteOf } from './lib/autos.ts';
import { linksToPutOn } from './lib/choices.ts';
import { LinkFact } from './kept.tsx';
import { LinkPicker } from './pages/tasks.tsx';
import { FindWindow } from './picker.tsx';
import { listed } from './lib/format.ts';
import { Chip, Empty, FormDialog, SectionHead } from './ui.tsx';

export type WebLink = ActionOutput<'projects.get'>['links'][number];
export type LinkPlace = { type: 'project' | 'purchase' | 'trip' | 'auto' | 'routine'; id: string };

const others = (l: WebLink, of: LinkPlace): Place[] => l.on.filter((x) => x.id !== of.id);
const AREA = { project: 'projects', trip: 'trips', auto: 'autos', purchase: 'purchases' } as const;
/** What a link can be put on from here. Routine maintenance has its own on its page. */
const PUT = Object.keys(AREA) as (keyof typeof AREA)[];
/** Whether this person may change what a link is on, and so what it says there. */
const mayChange = ({ access }: SignedIn, x: Pick<Place, 'type' | 'autoId'>): boolean => {
  // Routine maintenance is its car's, or its house's.
  const type = x.type === 'routine' ? (x.autoId ? 'auto' : 'purchase') : x.type;
  return type in AREA && access[AREA[type as keyof typeof AREA]] === 'all';
};
const names = (of: Place[]): string => listed(of.map((x) => x.name));

/** Add a link, or change one wherever it is. */
function LinkForm({
  of,
  edit,
  example = 'How it’s done, start to finish',
  onClose,
}: {
  of: LinkPlace;
  edit?: WebLink | undefined;
  example?: string | undefined;
  onClose: () => void;
}) {
  const act = useAct(),
    me = useMe(),
    rest = edit ? others(edit, of) : [],
    too = rest.filter((x) => mayChange(me, x)),
    not = rest.filter((x) => !mayChange(me, x));
  return (
    <FormDialog
      narrow
      title={edit ? 'Edit link' : 'Add a link'}
      submit={edit ? 'Save' : 'Add link'}
      onClose={onClose}
      initial={edit ? { title: edit.title, url: edit.url } : {}}
      intro={
        rest.length > 0 &&
        [
          too.length > 0 && `It changes on ${names(too)} too.`,
          not.length > 0 && `It stays as it is on ${names(not)}, which you can’t change.`,
        ]
          .filter(Boolean)
          .join(' ')
      }
      fields={[
        { name: 'url', label: 'Link', required: true, max: 2000, placeholder: 'https://www.youtube.com/watch?v=…' },
        { name: 'title', label: 'What it is', max: 200, placeholder: example },
      ]}
      onSubmit={(v) => {
        const link = { title: String(v['title'] ?? '').trim(), url: withScheme(String(v['url'])) };
        return edit ? act('links.update', { id: edit.id, ...link }) : act('links.add', { on: of, ...link });
      }}
    />
  );
}
const useTakeOff = (of: LinkPlace) => {
  const go = useDo();
  return (l: WebLink) => {
    const rest = others(l, of);
    void go(
      'links.take_off',
      { id: l.id, from: of },
      rest.length ? `Taken off. It’s still on ${names(rest)}` : 'Link removed',
    );
  };
};

/** The Links tab of anything: videos and pages, each kept once however many things it is on. */
export function SharedLinks({ of, links, can }: { of: LinkPlace; links: WebLink[]; can: boolean }) {
  const go = useDo(),
    me = useMe(),
    takeOff = useTakeOff(of),
    [open, setOpen] = useState<{ do: 'add' | 'find' } | { do: 'edit' | 'put'; link: WebLink } | null>(null),
    close = () => setOpen(null);
  return (
    <div className="stack">
      <SectionHead title="Links" sub="Videos and pages worth keeping. One link can be on several things">
        {can && (
          <span className="row wrap">
            <button type="button" className="btn" onClick={() => setOpen({ do: 'find' })}>
              <Link2 aria-hidden />
              Use a saved link
            </button>
            <button type="button" className="btn" onClick={() => setOpen({ do: 'add' })}>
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
                  const Icon = isVideo(l.url) ? CirclePlay : Link2,
                    rest = others(l, of),
                    does = [
                      ['Put on something else', Share2, () => setOpen({ do: 'put', link: l })],
                      ['Edit', Pencil, () => setOpen({ do: 'edit', link: l })],
                      ['Take off here', X, () => takeOff(l)],
                    ] as const;
                  return (
                    <tr key={l.id}>
                      <td data-label="" className="lead">
                        <span className="row">
                          <Icon aria-hidden className="muted" />
                          <span>
                            <a className="title" href={l.url} target="_blank" rel="noreferrer">
                              {linkName(l)}
                            </a>
                            {l.title && <span className="meta">{siteOf(l.url)}</span>}
                          </span>
                        </span>
                      </td>
                      <td data-label="Also on">
                        {rest.length ? (
                          <span className="chips">
                            {rest.map((x) => (
                              <Chip key={x.id} link={x} />
                            ))}
                          </span>
                        ) : (
                          <span className="muted">Only here</span>
                        )}
                      </td>
                      {can && (
                        <td data-label="" className="end">
                          <span className="row link-does">
                            {does.map(([what, I, does]) => (
                              <button
                                key={what}
                                type="button"
                                className="icon-btn"
                                title={what}
                                aria-label={`${what}: ${linkName(l)}`}
                                onClick={does}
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
      {open?.do === 'add' && <LinkForm of={of} onClose={close} />}
      {open?.do === 'edit' && <LinkForm of={of} edit={open.link} onClose={close} />}
      {open?.do === 'find' && (
        <FindWindow
          title="Use a saved link"
          label="Search by title or address"
          find={linksToPutOn(of)}
          onClose={close}
          onPick={(c) => void go('links.put_on', { id: c.id, on: of }).then(close)}
        />
      )}
      {open?.do === 'put' && (
        <LinkPicker
          types={PUT.filter((type) => mayChange(me, { type }))}
          onClose={close}
          onPick={({ type, id }) =>
            go('links.put_on', { id: open.link.id, on: { type: type as LinkPlace['type'], id } })
          }
        />
      )}
    </div>
  );
}

/** The links of something with no tabs of its own, such as routine maintenance. */
export function LinksCard({
  of,
  links,
  can,
  example,
}: {
  of: LinkPlace;
  links: WebLink[];
  can: boolean;
  example?: string;
}) {
  const takeOff = useTakeOff(of),
    [open, setOpen] = useState<WebLink | 'new' | null>(null);
  return (
    <section className="card pad stack sm">
      <div className="row between wrap">
        <h2>Videos and links</h2>
        {can && (
          <button type="button" className="link" onClick={() => setOpen('new')}>
            <Plus aria-hidden />
            Add a link
          </button>
        )}
      </div>
      {links.length ? (
        <div>
          {links.map((l) => (
            <LinkFact
              key={l.id}
              l={l}
              end={
                can && (
                  <span className="row">
                    <button
                      type="button"
                      className="link"
                      aria-label={`Edit ${linkName(l)}`}
                      onClick={() => setOpen(l)}
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={`Remove ${linkName(l)}`}
                      onClick={() => takeOff(l)}
                    >
                      <X aria-hidden />
                    </button>
                  </span>
                )
              }
            />
          ))}
        </div>
      ) : (
        <p className="muted">Add a YouTube video or a page that shows how it’s done.</p>
      )}
      {open && (
        <LinkForm of={of} edit={open === 'new' ? undefined : open} example={example} onClose={() => setOpen(null)} />
      )}
    </section>
  );
}
