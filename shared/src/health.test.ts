import { describe, expect, it } from 'vitest';
import {
  bodyMeasure,
  byWeek,
  inUnit,
  inUnitOrOwn,
  resultIn,
  isFitness,
  judge,
  markerTab,
  rangeText,
  sameUnit,
} from './health.ts';

const r = (low: number | null, high: number | null) => ({ low, high });

describe('judge', () => {
  it('prefers the target, then the optimal range, then the lab’s', () => {
    expect(judge(90, null, { target: r(80, 95), optimal: r(70, 85), lab: r(60, 110) }).status).toBe('optimal');
    expect(judge(90, null, { optimal: r(70, 85), lab: r(60, 110) })).toEqual({
      status: 'in_range',
      inLab: true,
      inOptimal: false,
    });
    expect(judge(120, null, { lab: r(60, 110) }).status).toBe('out_of_range');
    expect(judge(100, 'eq', { lab: r(60, 110) }).status).toBe('in_range');
  });

  it('uses the usual range when the lab printed none, and says unknown when nothing does', () => {
    expect(judge(50, null, { lab: r(null, null), conventional: r(60, 110) }).status).toBe('out_of_range');
    expect(judge(50, null, {}).status).toBe('unknown');
    expect(judge(null, null, { lab: r(60, 110) })).toEqual({ status: 'unknown', inLab: null, inOptimal: null });
  });

  it('judges a value outside the optimal range as out of range when there is no lab range', () => {
    expect(judge(10, null, { optimal: r(20, 30) }).status).toBe('out_of_range');
  });

  it('judges a bounded value only when every value it could be falls the same way', () => {
    expect(judge(0.2, 'lt', { lab: r(null, 1) }).inLab).toBe(true);
    expect(judge(0.2, 'lte', { lab: r(0.5, 1) }).inLab).toBe(false);
    expect(judge(0.8, 'lt', { lab: r(0.5, 1) }).inLab).toBeNull();
    expect(judge(5, 'gt', { lab: r(1, null) }).inLab).toBe(true);
    expect(judge(5, 'gte', { lab: r(1, 4) }).inLab).toBe(false);
    expect(judge(2, 'gt', { lab: r(1, 4) }).status).toBe('unknown');
  });
});

describe('rangeText', () => {
  it('reads a range the way a person would', () => {
    expect(rangeText(r(80, 100))).toBe('80–100');
    expect(rangeText(r(null, 100))).toBe('under 100');
    expect(rangeText(r(40, null))).toBe('over 40');
    expect(rangeText(r(null, null))).toBe('');
    expect(rangeText(undefined)).toBe('');
  });
});

describe('fitness and blood work', () => {
  it('splits the domains between the two tabs', () => {
    expect(['fitness', 'vital_sign', 'body_composition'].every(isFitness)).toBe(true);
    expect(['blood', 'urine', 'genetic', 'other'].some(isFitness)).toBe(false);
  });
  it('averages each week on its Monday, and skips a week with no day', () => {
    expect(
      byWeek([
        { on: '2026-12-06', value: 10 },
        { on: '2026-12-07', value: 20 },
        { on: '2026-12-13', value: 40 },
        { on: '2026-12-21', value: 5 },
      ]),
    ).toEqual([
      { on: '2026-11-30', value: 10 },
      { on: '2026-12-07', value: 30 },
      { on: '2026-12-21', value: 5 },
    ]);
  });
});

describe('what a scale measures', () => {
  it('is known by its key, else by its name', () => {
    expect(bodyMeasure({ key: 'weight', name: 'Mass' })).toBe('weight');
    expect(bodyMeasure({ key: 'my-weight', name: 'body weight' })).toBe('weight');
    expect(bodyMeasure({ key: 'steps', name: 'Steps' })).toBe('steps');
  });
  it('has a tab of its own', () => {
    expect(['body_composition', 'vital_sign', 'blood'].map(markerTab)).toEqual(['body', 'activity', 'blood']);
  });
});

describe('units', () => {
  it('are the same however they are written, and when one is missing', () => {
    expect(sameUnit('mg/dL', 'MG/dl')).toBe(true);
    expect(sameUnit('µg/L', 'μg / l')).toBe(true);
    expect(sameUnit(null, 'mg/dL')).toBe(true);
    expect(sameUnit('Lbs', 'lb')).toBe(true);
    expect(sameUnit('Hours', 'h')).toBe(true);
    expect(sameUnit('mcg/dL', 'µg/dL')).toBe(true);
    expect(sameUnit('10*3/uL', 'K/µL')).toBe(true);
    expect(sameUnit('x10^3/uL', '10³/uL')).toBe(true);
    expect(sameUnit('x10E3/uL', 'K/mcL')).toBe(true);
    expect(sameUnit('IU/L', 'U/L')).toBe(true);
    expect(sameUnit('IU/mL', 'U/mL')).toBe(false);
    expect(sameUnit('10^6/uL', 'K/uL')).toBe(false);
    expect(sameUnit('mL/min/1.73m²', 'mL/min/1.73 m2')).toBe(true);
    expect(sameUnit('mmol/L', 'mg/dL')).toBe(false);
  });
  it('turn into each other and back', () => {
    for (const [from, to, value, turned] of [
      ['kg', 'lbs', 80, 176.4],
      ['°C', 'F', 37, 98.6],
      ['minutes', 'h', 450, 7.5],
      ['kcal', 'kJ', 100, 418.4],
      ['sec', 'min', 27_000, 450],
      ['seconds', 'hours', 27_000, 7.5],
    ] as const) {
      expect(inUnit(value, from, to), from).toBe(turned);
      expect(inUnit(turned, to, from), to).toBeCloseTo(value, 1);
    }
    expect(inUnit(80, 'kg', null)).toBe(80);
  });
  it('stay as they are where there is no way', () => {
    expect(inUnit(80, 'kg', 'mg/dL')).toBeNull();
    expect(inUnitOrOwn(80, 'kg', 'mg/dL')).toEqual({ value: 80, unit: 'kg' });
    expect(inUnitOrOwn(80, 'kg', 'lb')).toEqual({ value: 176.4, unit: 'lb' });
    expect(inUnitOrOwn(3, null, null)).toEqual({ value: 3, unit: null });
  });
  it('are a blank one no more than none', () => {
    expect(inUnitOrOwn(80, 'kg', '')).toEqual({ value: 80, unit: 'kg' });
    expect(inUnit(80, '', 'lb')).toBe(80);
  });
  it('give a result in the unit asked for, by what it was converted to, else as printed', () => {
    const r = { value: 176.4, unit: 'lb', valueCanonical: 80, canonicalUnit: 'kg' },
      printed = { ...r, valueCanonical: null, canonicalUnit: null };
    expect(resultIn(r, 'kg')).toBe(80);
    expect(resultIn(r, 'lb')).toBe(176.4);
    expect(resultIn({ ...r, value: 176.38 }, 'lbs')).toBe(176.38);
    expect(resultIn(r, 'st')).toBeNull();
    expect(resultIn({ ...r, value: 90, unit: 'mg/dL', canonicalUnit: 'mmol/L' }, 'mg/dL')).toBe(90);
    expect(resultIn(printed, 'kg')).toBeCloseTo(80, 1);
    expect(resultIn({ ...printed, unit: null }, 'kg')).toBe(176.4);
    // One with no unit is in what it was converted to, never in what the marker has since.
    expect(resultIn({ ...r, value: 80, unit: '' }, 'st')).toBeNull();
    expect(resultIn({ ...printed, value: null }, 'kg')).toBeNull();
  });
});
