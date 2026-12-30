import { describe, expect, it } from 'vitest';
import {
  axisFromZero,
  change,
  contactLine,
  dayTicks,
  isSparse,
  slots,
  tickLabel,
  trailingWeek,
  valueOf,
  withBreaks,
} from './health.ts';

describe('a line from the back of an insurance card', () => {
  it('links a number or a website, and nothing else', () => {
    for (const [line, name, value, href] of [
      ['Customer service: 800-555-0100', 'Customer service', '800-555-0100', 'tel:8005550100'],
      ['Find a doctor: 800-555-CARE (2273)', 'Find a doctor', '800-555-CARE (2273)', 'tel:8005552273'],
      ['Main: 800-555-0100 EXT 5', 'Main', '800-555-0100 EXT 5', 'tel:8005550100'],
      ['Hours: 8-5 M-F', 'Hours', '8-5 M-F', null],
      ['Office: 123 MAIN ST', 'Office', '123 MAIN ST', null],
      ['Printed: 2026-01-02', 'Printed', '2026-01-02', null],
      ['TTY: 711', 'TTY', '711', 'tel:711'],
      ['Pharmacy: www.example.com/rx', 'Pharmacy', 'www.example.com/rx', 'https://www.example.com/rx'],
      ['https://example.com', '', 'https://example.com', 'https://example.com'],
      ['Hours: 9 to 5 on weekdays', 'Hours', '9 to 5 on weekdays', null],
      ['Site: javascript:alert(1)', 'Site', 'javascript:alert(1)', null],
      ['Show this card', '', 'Show this card', null],
    ] as const)
      expect(contactLine(line)).toEqual({ name, value, href });
  });
});

describe('fitness charts', () => {
  const at = (...v: [string, number][]) => v.map(([on, value]) => ({ on, value }));
  it('says minutes as hours, and never 60 of them', () => {
    expect(valueOf(412, 'min')).toBe('6 h 52 min');
    expect(valueOf(419.7, 'min')).toBe('7 h 0 min');
    expect(valueOf(45, 'min')).toBe('45 min');
    expect(valueOf(91, 'score')).toBe('91');
    expect(valueOf(60, '%')).toBe('60%');
    expect(valueOf(33.52, 'C')).toBe('33.5 °C');
    expect(valueOf(172, 'lb')).toBe('172.0 lb');
  });
  it('averages the week that ends on each day, by date and not by count', () => {
    expect(trailingWeek(at(['2026-12-01', 10], ['2026-12-07', 20], ['2026-12-08', 40])).map((d) => d.value)).toEqual([
      10, 15, 30,
    ]);
  });
  it('says how much something changed, a week against a week', () => {
    // Two days of the first week, one that neither week has, and two of the last.
    const days = at(['2026-01-01', 10], ['2026-01-07', 20], ['2026-01-10', 99], ['2026-01-24', 30], ['2026-01-30', 40]);
    expect(change(days)).toEqual({ to: 35, by: 20 });
    expect(change(days.slice(0, 2))).toBeNull();
    expect(change([])).toBeNull();
  });
  it('breaks the line only after more than two weeks of nothing', () => {
    expect(withBreaks(at(['2026-01-01', 1], ['2026-01-15', 2], ['2026-01-30', 3]))).toEqual([
      { on: '2026-01-01', value: 1 },
      { on: '2026-01-15', value: 2 },
      { on: '2026-01-16', value: null },
      { on: '2026-01-30', value: 3 },
    ]);
  });
  it('knows a weight now and then from a tracker’s days', () => {
    const days = slots('2026-01-01', '2026-02-01', 1).map((on) => ({ on, value: 1 }));
    expect(days).toHaveLength(32);
    expect(isSparse(days)).toBe(false);
    expect(isSparse(slots('2026-01-01', '2026-12-01', 30).map((on) => ({ on, value: 1 })))).toBe(true);
    expect(isSparse([])).toBe(true);
  });
  it('names days inside the chart, each once', () => {
    expect(dayTicks('2026-01-01', '2026-01-31', 3)).toEqual(['2026-01-06', '2026-01-16', '2026-01-26']);
    expect(dayTicks('2026-01-01', '2026-01-02', 5)).toEqual(['2026-01-01', '2026-01-02']);
    expect([tickLabel('2026-01-01', false), tickLabel('2026-01-01', true)]).toEqual(['Jan 1', 'Jan 2026']);
  });
  it('picks round steps from zero, and one even for nothing', () => {
    expect(axisFromZero(11_200, [1000, 2500, 5000])).toEqual([0, 2500, 5000, 7500, 10_000, 12_500]);
    expect(axisFromZero(0, [60, 120])).toEqual([0, 60]);
    expect(axisFromZero(90_000, [1000])).toEqual([0, 100_000]);
  });
});
