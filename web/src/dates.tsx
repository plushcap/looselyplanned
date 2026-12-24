import type { ActionOutput } from '@lp/server/api';
import {
  Bot,
  Briefcase,
  CakeSlice,
  Calendar,
  Check,
  Copy,
  Flower2,
  Handshake,
  Heart,
  MessageSquare,
  Phone,
  type LucideIcon,
} from 'lucide-react';
import { useDo, useMe } from './lib/api.ts';
import { dueIn, ordinal } from './lib/format.ts';
import { Avatar, ItemLink, toast } from './ui.tsx';

export const DATE_ICON: Record<string, LucideIcon> = {
  birthday: CakeSlice,
  anniversary: Heart,
  death: Flower2,
  'work-anniversary': Briefcase,
  'met-on': Handshake,
  other: Calendar,
};
export const DATE_KIND_NAME: Record<string, string> = {
  birthday: 'Birthday',
  anniversary: 'Anniversary',
  death: 'Passed away',
  'work-anniversary': 'Work anniversary',
  'met-on': 'Met',
  other: 'Another date',
};
type Upcoming = ActionOutput<'dates.upcoming'>[number];
export const dateTitle = (d: Pick<Upcoming, 'kind' | 'contactName' | 'turning' | 'label'>): string =>
  d.kind === 'birthday'
    ? d.turning
      ? `${d.contactName} turns ${d.turning}`
      : `${d.contactName}’s birthday`
    : d.kind === 'anniversary'
      ? `${d.contactName}’s ${d.turning ? `${ordinal(d.turning)} ` : ''}anniversary`
      : `${d.contactName}: ${d.label || DATE_KIND_NAME[d.kind]?.toLowerCase() || 'date'}`;
export function DateRow({ d }: { d: Upcoming }) {
  const { today } = useMe(),
    I = DATE_ICON[d.kind]!;
  return (
    <ItemLink type="contact" id={d.contactId} className="item">
      <span className="with-badge">
        <Avatar name={d.contactName} photo={d.hasPhoto && d.contactId} size="md" />
        <span className="corner">
          <I aria-hidden />
        </span>
      </span>
      <span className="grow">
        <span className="title">{dateTitle(d)}</span>
        <span className="meta">{dueIn(d.on, d.daysUntil, today)}</span>
      </span>
    </ItemLink>
  );
}
export function BirthdayCard({ c }: { c: ActionOutput<'home.get'>['birthdays'][number] }) {
  const go = useDo(),
    occasion = c.kind === 'birthday' ? 'birthday' : c.kind === 'anniversary' ? 'anniversary' : c.label;
  const sms = `sms:${c.phone ?? ''}?&body=${encodeURIComponent(c.message)}`;
  return (
    <section className="card pad bday stack">
      <div className="row" style={{ gap: 16 }}>
        <Avatar name={c.name} photo={c.hasPhoto && c.contactId} size="lg" />
        <div>
          <h2>{c.belated ? `${c.name}’s ${occasion} was yesterday` : `It’s ${c.name}’s ${occasion}`}</h2>
          {c.age && (
            <p className="meta">
              {c.kind === 'birthday' ? `${c.belated ? 'Turned' : 'Turning'} ${c.age}` : `${ordinal(c.age)} year`}
            </p>
          )}
        </div>
      </div>
      <div className="note" style={{ display: 'block' }}>
        <div className="row between">
          <span className="overline">
            {c.draftBy ? (
              <>
                <Bot aria-hidden />
                {c.draftBy} drafted this
              </>
            ) : (
              'A message to start from'
            )}
          </span>
          <button
            type="button"
            className="icon-btn"
            aria-label="Copy the message"
            onClick={() =>
              void navigator.clipboard.writeText(c.message).then(
                () => toast('Copied'),
                () => toast('This browser didn’t allow copying.', { bad: true }),
              )
            }
          >
            <Copy aria-hidden />
          </button>
        </div>
        <p>{c.message}</p>
      </div>
      <div className="row wrap">
        {c.phone && (
          <>
            <a className="btn primary" href={sms}>
              <MessageSquare aria-hidden />
              Text
            </a>
            <a className="btn" href={`tel:${c.phone}`}>
              <Phone aria-hidden />
              Call
            </a>
          </>
        )}
        {c.mayMark && (
          <button
            type="button"
            className="btn"
            onClick={() => void go('dates.mark_wished', { id: c.id, year: c.year }, 'Marked as wished')}
          >
            <Check aria-hidden />
            Wished
          </button>
        )}
      </div>
    </section>
  );
}
