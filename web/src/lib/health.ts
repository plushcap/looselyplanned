// What the Health pages and the contact form both say about a health record.

/** A stored value's label, or the value itself when the list has none for it. */
export const label = (o: Record<string, string>, v: string): string => o[v] ?? v;
export const opts = (o: Record<string, string>) => Object.entries(o) as [string, string][];
export const VISIBILITY: [string, string][] = [
  ['person_and_adults', 'The person and the adults'],
  ['adults', 'Adults only'],
  ['everyone', 'Everyone with Health'],
  ['only_me', 'Only me'],
];
