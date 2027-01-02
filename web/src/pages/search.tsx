import { Search } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';
import { useAction } from '../lib/api.ts';
import { plural } from '../lib/format.ts';
import { Empty, ItemRow, Loading, PageHead, Problem, SearchBox, TYPE_NAME, useSettled } from '../ui.tsx';

export default function SearchPage() {
  const [params, setParams] = useSearchParams(),
    asked = params.get('q') ?? '',
    [q, setQ] = useState(asked),
    settled = useSettled(q.trim());
  useEffect(() => setQ(asked), [asked]);
  useEffect(() => {
    if (settled && settled !== asked) setParams({ q: settled }, { replace: true });
  }, [settled]); // oxlint-disable-line react-hooks/exhaustive-deps -- follows typing only
  const { data, error } = useAction('search.all', { search: settled || '-' }, settled.length > 0);
  return (
    <>
      <PageHead title="Search" sub={settled && data ? plural(data.length, 'result') : 'Everything you may see'} />
      <SearchBox label="Search everything" value={q} onChange={setQ} />
      {error && <Problem error={error} />}
      {settled && !data && !error && <Loading />}
      {settled && data && (
        <div className="card">
          {data.length ? (
            <div className="list many">
              {data.map((r) => (
                <ItemRow
                  key={r.type + r.id}
                  type={r.type}
                  id={r.id}
                  of={r.homeId ? { type: 'house', id: r.homeId } : null}
                  title={r.title}
                  meta={[TYPE_NAME[r.type], r.detail].filter(Boolean).join(' · ')}
                />
              ))}
            </div>
          ) : (
            <Empty icon={Search} title="Nothing found">
              Try fewer letters, or another word.
            </Empty>
          )}
        </div>
      )}
    </>
  );
}
