import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { TOTP } from 'otpauth';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

// The limits on tries are off in the other tests, which make more of them than anyone would.
vi.stubEnv('NODE_ENV', 'development');
vi.stubEnv('LOG_LEVEL', 'silent');
const { config } = await import('../core/config.ts');
const auth = await import('../auth/service.ts');
const { PASSWORD, addPasskey, freshHousehold, joined } = await import('../test/helpers.ts');
const { createApp } = await import('./app.ts');

let server: Server, port: number, owner: Awaited<ReturnType<typeof freshHousehold>>['owner'];
beforeAll(async () => {
  ({ owner } = await freshHousehold());
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  ({ port } = server.address() as AddressInfo);
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
});
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const join = async (name: string) => (await joined(owner, name)).session;
/** Sends the body in two parts, with what `between` does in the middle of it. */
const post = (path: string, body: unknown, s?: Awaited<ReturnType<typeof join>>, between?: () => Promise<unknown>) =>
  new Promise<{ status: number; body: string; cookies: string[] }>((done, fail) => {
    const text = JSON.stringify(body);
    const req = request(
      {
        port,
        path: `/api${path}`,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(text),
          origin: new URL(config().APP_URL).origin,
          ...(s
            ? { cookie: `lp_session=${encodeURIComponent(auth.sessionCookie(s.token))}`, 'x-csrf-token': s.csrf }
            : {}),
        },
      },
      (res) => {
        let got = '';
        res.on('data', (d) => (got += String(d)));
        res.on('end', () => done({ status: res.statusCode!, body: got, cookies: res.headers['set-cookie'] ?? [] }));
      },
    );
    req.on('error', fail);
    req.write(text.slice(0, 1));
    void (between ? wait(300).then(between) : Promise.resolve()).then(() => req.end(text.slice(1)), fail);
  });
it('counts wrong passwords for a name, and not right ones', async () => {
  await join('Tess');
  await join('Uma');
  const signIn = async (username: string, password: string) =>
    (await post('/sign-in/password', { username, password })).status;
  for (let i = 0; i < 6; i++) expect(await signIn('uma', PASSWORD)).toBe(200);
  for (let i = 0; i < 5; i++) expect(await signIn('Tess', 'guess guess guess')).toBe(401);
  expect(await signIn(' tess', PASSWORD)).toBe(429);
  // Of that name only.
  expect(await signIn('uma', PASSWORD)).toBe(200);
  // Right, with the code still to come: said each time, and never counted.
  const { who } = await joined(owner, 'Zoe');
  const { secret } = await auth.startTotp(who);
  await auth.confirmTotp(who, new TOTP({ secret }).generate());
  for (let i = 0; i < 7; i++)
    expect((await post('/sign-in/password', { username: 'zoe', password: PASSWORD })).body).toContain('CODE_REQUIRED');
});
it('asks again who it is when the rest of a request is long in coming', async () => {
  const s = await join('Vic');
  await addPasskey((await auth.ctxForSession(auth.sessionCookie(s.token)))!.ctx, 'vic');
  const late = (end: boolean) => async () => {
    if (end) await auth.signOut(auth.sessionCookie(s.token));
    await wait(1000);
  };
  expect((await post('/actions/tasks.list', {}, s, late(false))).status).toBe(200);
  expect((await post('/actions/tasks.list', {}, s, late(true))).status).toBe(401);
});
it('signs out what has ended already, and ends the session a new one replaces', async () => {
  const s = await join('Wes');
  const open = () => auth.ctxForSession(auth.sessionCookie(s.token));
  expect((await post('/sign-in/password', { username: 'wes', password: PASSWORD }, s)).status).toBe(200);
  expect(await open()).toBeNull();
  const out = await post('/sign-out', {}, s);
  expect(out.status).toBe(200);
  expect(out.cookies.join()).toMatch(/lp_session=;/);
});
