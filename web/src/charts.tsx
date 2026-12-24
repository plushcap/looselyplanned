import type { ResponsiveLine } from '@nivo/line';
import { useId, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from 'react';

/**
 * The colours a chart draws with, read from the page's own custom properties, so a chart follows light and dark as the
 * rest of the page does. Nivo can't take var(--…), and the properties hold light-dark() pairs, so each is resolved by a
 * hidden element's computed color and read again when the theme changes.
 */
type Theme = NonNullable<ComponentProps<typeof ResponsiveLine>['theme']>;
export interface ChartColors {
  text: string;
  ink: string;
  grid: string;
  axis: string;
  panel: string;
  accent: string;
  good: string;
  warning: string;
  /** A size as the rest of the page would draw it. A chart is outside the page's zoom (styles.css). */
  px: (n: number) => number;
  nivo: Theme;
}
const ROLES = {
  text: '--muted',
  ink: '--ink',
  grid: '--hairline',
  axis: '--control',
  panel: '--panel',
  accent: '--accent',
  good: '--success',
  warning: '--warning',
} as const;

function read(): ChartColors {
  const probe = document.createElement('span');
  probe.hidden = true;
  document.body.append(probe);
  const c = Object.fromEntries(
    Object.entries(ROLES).map(([role, name]) => {
      probe.style.color = `var(${name})`;
      return [role, getComputedStyle(probe).color];
    }),
  ) as Record<keyof typeof ROLES, string>;
  probe.remove();
  const zoom = Number(getComputedStyle(document.documentElement).getPropertyValue('--zoom')) || 1,
    px = (n: number) => n * zoom,
    fontSize = px(12);
  return {
    ...c,
    px,
    nivo: {
      background: 'transparent',
      text: { fontSize, fill: c.text, fontFamily: 'inherit' },
      axis: {
        domain: { line: { stroke: c.axis, strokeWidth: 1 } },
        ticks: { line: { stroke: c.axis, strokeWidth: 1 }, text: { fontSize, fill: c.text } },
        legend: { text: { fontSize, fill: c.ink } },
      },
      grid: { line: { stroke: c.grid, strokeWidth: 1 } },
      markers: {
        lineColor: c.axis,
        text: {
          fontSize,
          fill: c.text,
          fontFamily: 'inherit',
          outlineWidth: 0,
          outlineColor: 'transparent',
          outlineOpacity: 0,
        },
      },
      crosshair: { line: { stroke: c.text } },
    },
  };
}
let cached: ChartColors | null = null;
const listeners = new Set<() => void>();
const changed = () => {
  cached = null;
  for (const l of listeners) l();
};
let observer: MutationObserver | null = null,
  media: MediaQueryList | null = null;
// One watcher of the theme for every chart on the page, there while any chart is.
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!observer) {
    observer = new MutationObserver(changed);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    media = matchMedia('(prefers-color-scheme: dark)');
    media.addEventListener('change', changed);
    window.addEventListener('resize', changed);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    observer?.disconnect();
    media?.removeEventListener('change', changed);
    window.removeEventListener('resize', changed);
    observer = media = null;
  };
}
export const useChartColors = (): ChartColors => useSyncExternalStore(subscribe, () => (cached ??= read()));

/**
 * A chart with its title and a sentence saying what it shows, for anyone who can't see it, and its numbers as a table
 * one press away.
 */
export function ChartFigure({
  title,
  summary,
  table,
  children,
}: {
  title: string;
  summary: string;
  table: { head: string[]; rows: ReactNode[][] };
  children: ReactNode;
}) {
  const [showTable, setShowTable] = useState(false),
    id = useId();
  return (
    <figure className="chart-figure" aria-labelledby={`${id}-t`} aria-describedby={`${id}-s`}>
      <div className="row between wrap">
        <div>
          <h2 id={`${id}-t`}>{title}</h2>
          <p className="meta" id={`${id}-s`}>
            {summary}
          </p>
        </div>
        <button type="button" className="link" aria-expanded={showTable} onClick={() => setShowTable((v) => !v)}>
          {showTable ? 'Show the chart' : 'Show the data'}
        </button>
      </div>
      {showTable ? (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                {table.head.map((h) => (
                  <th key={h}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {table.rows.map((r, i) => (
                <tr key={i}>
                  {r.map((c, j) => (
                    <td key={j}>{c}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="chart" aria-hidden>
          {children}
        </div>
      )}
    </figure>
  );
}
