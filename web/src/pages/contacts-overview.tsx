import { Building2, Home, Lock, MapPin, Tag, Users } from 'lucide-react';
import { Link } from 'react-router';
import { useAction, useMe } from '../lib/api.ts';
import { ago, dueIn } from '../lib/format.ts';
import { Block, Fact, Related } from '../panes.tsx';
import { Avatar, ItemLink, Loading, Problem } from '../ui.tsx';
import { BirthdayCard, dateTitle } from '../dates.tsx';

const MOST = 200;
/** What the Contacts page shows beside the list until someone is opened. */
export function ContactsOverview() {
  const { today } = useMe(),
    { data: all, error } = useAction('contacts.list', { limit: MOST }),
    { data: soon, error: noDates } = useAction('dates.upcoming', { days: 60 }),
    // Not kept for reading offline, so the rest shows without them.
    households = useAction('contacts.list_households', {}).data ?? [],
    todays = useAction('home.get', {}).data?.birthdays ?? [];
  if (!all) return error ? <Problem error={error} /> : <Loading />;
  const { contacts } = all,
    // Counting only makes sense with everyone here.
    whole = all.total <= contacts.length,
    kinds = all.tags
      .map((t) => ({ ...t, n: contacts.filter((c) => c.tags.includes(t.key)).length }))
      .filter((t) => t.n)
      .toSorted((a, b) => b.n - a.n)
      .slice(0, 10),
    organizations = contacts.filter((c) => c.kind === 'organization').length,
    newest = contacts.toSorted((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).slice(0, 6);
  return (
    <>
      <div>
        <h2>Who is in here</h2>
        <p className="meta">Pick someone in the list to open them here.</p>
      </div>
      {todays.map((c) => (
        <BirthdayCard key={c.id} c={c} />
      ))}
      <div className="overview">
        <Block
          title="Coming up"
          end={
            <Link className="link" to="/calendar">
              All dates
            </Link>
          }
        >
          {soon?.slice(0, 10).map((d) => (
            <Fact
              key={d.id}
              pre={<Avatar name={d.contactName} photo={d.hasPhoto && d.contactId} />}
              end={dueIn(d.on, d.daysUntil, today)}
            >
              <ItemLink type="contact" id={d.contactId}>
                {dateTitle(d)}
              </ItemLink>
            </Fact>
          ))}
          {!soon && (noDates ? <Problem error={noDates} /> : <Loading />)}
          {soon && !soon.length && <p className="muted">No dates in the next 60 days.</p>}
        </Block>
        {whole && contacts.length > 0 && (
          <Block title="By kind">
            <Fact icon={Users} end={contacts.length - organizations}>
              People
            </Fact>
            <Fact icon={Building2} end={organizations}>
              Organizations
            </Fact>
            {kinds.map((t) => (
              <Fact key={t.key} icon={Tag} end={t.n}>
                {t.label}
              </Fact>
            ))}
          </Block>
        )}
        {households.length > 0 && (
          <Block title="Households">
            {households.slice(0, 12).map((h) => (
              <Fact
                key={h.id}
                icon={Home}
                meta={h.members.map((m, i) => (
                  <span key={m.id}>
                    {i > 0 && ', '}
                    <Link to={`/contacts/${m.id}`}>{m.displayName}</Link>
                  </span>
                ))}
                end={h.cardList && 'Holiday card'}
              >
                {h.name}
              </Fact>
            ))}
          </Block>
        )}
        {whole && newest.length > 0 && (
          <Block title="Recently added">
            {newest.map((c) => (
              <Fact
                key={c.id}
                pre={<Avatar name={c.displayName} photo={c.hasPhoto && c.id} />}
                end={ago(String(c.createdAt))}
              >
                <ItemLink type="contact" id={c.id}>
                  {c.displayName}
                </ItemLink>
              </Fact>
            ))}
          </Block>
        )}
      </div>
      <p className="row meta">
        <Lock aria-hidden />
        Private contacts are visible only to the person who added them.
      </p>
    </>
  );
}
/** What goes with an open contact: who shares their household, and whose dates come next. */
export function ContactSide({ id }: { id: string }) {
  const { today } = useMe(),
    { data: c, error } = useAction('contacts.get', { id }),
    { data: soon, error: noDates } = useAction('dates.upcoming', { days: 60 });
  // Beside it, the contact itself says what is wrong.
  if (!c || c.id !== id) return error ? null : <Loading />;
  if (!soon && !noDates) return <Loading />;
  const next = (soon ?? []).filter((d) => d.contactId !== id).slice(0, 8),
    mail = c.addresses.find((a) => a.isMailing) ?? c.addresses[0];
  return (
    <>
      {c.household && (
        <Related title={c.household.name}>
          {c.household.members.map((m) => (
            <Fact key={m.id} pre={<Avatar name={m.displayName} />}>
              <ItemLink type="contact" id={m.id}>
                {m.displayName}
              </ItemLink>
            </Fact>
          ))}
          {mail?.formatted && (
            <Fact icon={MapPin}>
              <span className="pre">{mail.formatted}</span>
            </Fact>
          )}
        </Related>
      )}
      {next.length > 0 && (
        <Related title="Coming up">
          {next.map((d) => (
            <Fact
              key={d.id}
              pre={<Avatar name={d.contactName} photo={d.hasPhoto && d.contactId} />}
              end={dueIn(d.on, d.daysUntil, today)}
            >
              <ItemLink type="contact" id={d.contactId}>
                {dateTitle(d)}
              </ItemLink>
            </Fact>
          ))}
        </Related>
      )}
      {soon && !c.household && !next.length && <p className="muted">No dates for anyone else in the next 60 days.</p>}
    </>
  );
}
