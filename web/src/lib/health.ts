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
/** A line from the back of an insurance card, "Customer service: 800-555-0100", with a link for a number or a website. */
export function contactLine(line: string): { name: string; value: string; href: string | null } {
  // The first colon that isn't a website's own.
  const at = line.search(/:(?!\/\/)/),
    name = at < 0 ? '' : line.slice(0, at).trim(),
    value = (at < 0 ? line : line.slice(at + 1)).trim();
  // "800-555-CARE (2273) ext. 5" is dialed by its capitals' keys, without the digits that spell them again or the
  // extension. Only what has a phone number's length is one: hours, dates and addresses aren't.
  const number = value.replace(/\s*(?:ext\.?|x)\s*\d+$/i, '').replace(/\s*\(\d+\)$/, ''),
    dial = number
      .replace(/[A-Z]/g, (c) => '22233344455566677778889999'[c.charCodeAt(0) - 65]!)
      .replace(/[\s().-]/g, '');
  const phone = /^[+(]?\d/.test(number) && !/\s[A-Z]/.test(number) && /^(?:[2-9]11|1?\d{10}|\+\d{8,15})$/.test(dial),
    site = /^(?:https?:\/\/)?((?:[a-z\d-]+\.)+[a-z]{2,}(?:\/\S*)?)$/i.exec(value);
  return { name, value, href: phone ? `tel:${dial}` : site ? `https://${site[1]}` : null };
}
