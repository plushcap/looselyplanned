/**
 * What of `now` differs from what a form was opened with: only that is sent, so a form left open never undoes what someone
 * else did meanwhile. Empty text and nothing are the same.
 */
export function changed<T extends object>(was: object, now: T): Partial<T> {
  const said = (x: unknown) => JSON.stringify(x === '' || x === undefined ? null : x);
  return Object.fromEntries(
    Object.entries(now).filter(([k, v]) => said(v) !== said((was as Record<string, unknown>)[k])),
  ) as Partial<T>;
}
