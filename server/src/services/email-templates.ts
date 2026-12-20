/**
 * The emails the app sends, one function each: plain text, and the same words as simple HTML. Add one here as it is
 * needed. Names and other text people wrote are escaped in the HTML, and a link is only ever one the server made.
 */
export interface Email {
  /** Which template, for the log: never the subject, which can name people. */
  template: string;
  subject: string;
  text: string;
  html: string;
}

const escape = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);

/** Paragraphs of text, and an optional button, as a short HTML email that reads like the plain one. */
function layout(paragraphs: string[], button?: { label: string; url: string }): string {
  const p = paragraphs.map((t) => `<p style="margin:0 0 16px">${escape(t)}</p>`);
  if (button)
    p.splice(
      1,
      0,
      `<p style="margin:0 0 16px"><a href="${escape(button.url)}" style="display:inline-block;padding:12px 20px;` +
        `border-radius:10px;background:#6b3f69;color:#ffffff;text-decoration:none;font-weight:600">` +
        `${escape(button.label)}</a></p>`,
    );
  return (
    '<!doctype html><html><body style="margin:0;padding:24px;font-family:system-ui,-apple-system,sans-serif;' +
    `font-size:16px;line-height:1.5;color:#2a2230">${p.join('')}` +
    '<p style="margin:24px 0 0;font-size:13px;color:#6f6675">Loosely Planned</p></body></html>'
  );
}

/** When something ends, in the household's time zone: "Wednesday, December 23 at 9:15 AM". */
export const whenIn = (at: Date, timeZone: string): string =>
  new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })
    .format(at)
    .replace(/, (\d{1,2}:\d\d)/, ' at $1');

export function inviteEmail(i: {
  to: string;
  from: string;
  household: string;
  url: string;
  expires: string;
  replacesSignIn: boolean;
}): Email {
  const lines = i.replacesSignIn
    ? [
        `Hi ${i.to}, ${i.from} made you a new way into ${i.household} on Loosely Planned.`,
        `Using it replaces your password, passkeys and authenticator app, and signs you out everywhere. It works once, until ${i.expires}.`,
        `If you didn’t ask for this, don’t use the link, and talk to ${i.from}.`,
      ]
    : [
        `Hi ${i.to}, ${i.from} invited you to ${i.household} on Loosely Planned.`,
        `Open the link to choose a username and password. It works once, until ${i.expires}.`,
        'If you weren’t expecting this, you can ignore it.',
      ];
  const label = i.replacesSignIn ? 'Set up your sign-in' : 'Join the household';
  return {
    template: i.replacesSignIn ? 'invite.replace' : 'invite',
    subject: i.replacesSignIn
      ? `A new sign-in for ${i.household} on Loosely Planned`
      : `${i.from} invited you to ${i.household} on Loosely Planned`,
    text: [lines[0], `${label}: ${i.url}`, ...lines.slice(1)].join('\n\n') + '\n',
    html: layout(lines, { label, url: i.url }),
  };
}

export function testEmail(household: string): Email {
  const lines = [`Email from ${household} on Loosely Planned works.`, 'Invitations can now be sent by email.'];
  return {
    template: 'test',
    subject: 'Loosely Planned can send email',
    text: lines.join('\n\n') + '\n',
    html: layout(lines),
  };
}
