import { describe, expect, it } from 'vitest';
import {
  WHOLE,
  housePath,
  lastChanged,
  leftText,
  linesOf,
  placesOf,
  usedText,
  type House,
  type Routine,
  type Time,
} from './house.ts';

const part = (id: string, onHand: number, more = {}) => ({ id, name: id, onHand, applianceId: null, ...more }),
  need = (kindId: string, place: string, quantity = 1) => ({ kindId, place, quantity }),
  routine = (more: object) =>
    ({ id: 'r', state: 'ok', roomIds: [], applianceIds: [], needs: [], times: [], ...more }) as unknown as Routine,
  house = (more: object) =>
    ({
      rooms: [
        { id: 'kitchen', name: 'Kitchen' },
        { id: 'basement', name: 'Basement' },
      ],
      appliances: [{ id: 'furnace', name: 'Furnace', roomId: 'basement' }],
      kinds: [],
      routines: [],
      ...more,
    }) as unknown as House;

describe('a house in words', () => {
  it('says how long is left', () => {
    expect(leftText({ state: 'ok', daysLeft: 1 })).toBe('1 day left');
    expect(leftText({ state: 'overdue', daysLeft: -19 })).toBe('19 days over');
    expect(leftText({ state: 'soon', daysLeft: 0 })).toBe('Due today');
    expect(leftText({ state: 'ok', daysLeft: null })).toBe('No date');
    expect(leftText({ state: 'done', daysLeft: null })).toBe('Done');
  });
  it('says where, and what was used', () => {
    expect(housePath('h')).toBe('/house/h');
    expect(housePath('h', 'rooms', 'k')).toBe('/house/h/rooms/k');
    expect(placesOf(house({}), { roomIds: ['kitchen'], applianceIds: ['furnace'] })).toBe('Kitchen, Furnace');
    const p = (name: string, quantity: number) => ({ name, quantity });
    expect(usedText({ parts: [p('Acme', 1), p('Acme', 1), p('Other', 1)] } as unknown as Time)).toBe(
      'Used 2 of Acme and 1 of Other',
    );
    expect(usedText({ parts: [] } as unknown as Time)).toBe('');
  });
});
describe('the supplies of a house', () => {
  it('are counted by kind, any brand toward what a time takes, and only the first says what is short', () => {
    const h = house({
      kinds: [{ id: 'k', name: '16 x 25 x 1', parts: [part('a', 1), part('b', 1)] }],
      routines: [routine({ applianceIds: ['furnace'], needs: [need('k', 'Hall', 2), need('k', 'Den')] })],
    });
    expect(linesOf(h)).toMatchObject([
      { id: 'a', need: 3, short: 1, group: 'Basement', uses: [{ places: ['Hall', 'Den'] }] },
      { id: 'b', need: 3, short: 0, group: 'Basement' },
    ]);
  });
  it('are under their one room, else the whole house, which comes last', () => {
    const h = house({
      kinds: [
        { id: 'k1', name: 'Bulb', parts: [part('bulb', 0)] },
        { id: 'k2', name: 'Belt', parts: [part('belt', 0, { applianceId: 'furnace' })] },
        { id: 'k3', name: 'Filter', parts: [] },
        { id: 'k4', name: 'Old', parts: [part('old', 0)] },
      ],
      routines: [
        routine({ roomIds: ['kitchen', 'basement'], needs: [need('k1', '')] }),
        routine({ roomIds: ['kitchen'], needs: [need('k3', '', 2)] }),
        // Finished, it needs nothing more.
        routine({ state: 'done', roomIds: ['kitchen'], needs: [need('k4', '')] }),
      ],
    });
    expect(linesOf(h).map((l) => [l.kind, l.group, l.short])).toEqual([
      ['Belt', 'Basement', 0],
      ['Filter', 'Kitchen', 2],
      ['Bulb', WHOLE, 1],
      ['Old', WHOLE, 0],
    ]);
    expect(linesOf(h)[1]).toMatchObject({ id: 'k3', supply: null });
  });
  it('say when each place last had one', () => {
    const n = need('k', 'Hall') as Routine['needs'][number],
      h = house({ kinds: [{ id: 'k', name: 'Filter', parts: [part('a', 0)] }] }),
      time = (doneOn: string, partId: string | null, place: string) => ({ doneOn, parts: [{ partId, place }] });
    const r = routine({
      times: [time('2026-12-01', 'x', 'Hall'), time('2026-11-01', 'a', 'Den'), time('2026-10-01', null, 'Hall')],
    });
    expect(lastChanged(h, r, n)).toBe('2026-10-01');
    expect(lastChanged(h, routine({}), n)).toBeNull();
  });
});
