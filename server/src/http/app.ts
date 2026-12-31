import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { FILE_KINDS, SYNC_EVERY, SYNC_TIMES_MAX } from '@lp/shared';
import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { ipKeyGenerator, rateLimit, type Options } from 'express-rate-limit';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import { z } from 'zod';
import * as auth from '../auth/service.ts';
import { registry } from '../actions/registry.ts';
import { addDocument, readDocument } from '../actions/library.ts';
import { setCardPhoto } from '../actions/health-insurance.ts';
import { addHealthDocument, healthDocumentInput, readHealthDocument, type FileRecord } from '../actions/health.ts';
import * as backups from '../backup/service.ts';
import * as onedrive from '../backup/onedrive.ts';
import * as homeAssistant from '../services/home-assistant.ts';
import { OWNER_TYPES } from '../services/links.ts';
import * as hevy from '../services/hevy.ts';
import * as whoop from '../services/whoop.ts';
import * as withings from '../services/withings.ts';
import { readAgeHeader } from '../backup/format.ts';
import { s3Commands } from '../backup/s3.ts';
import { askS3, checkBackup, makeBackup } from '../backup/worker-client.ts';
import { date, runAction, timeZone } from '../core/action.ts';
import { config, isProduction, mcpUrl } from '../core/config.ts';
import { requireAccess, type Ctx } from '../core/context.ts';
import { sameText } from '../core/crypto.ts';
import { AppError, forbidden, invalid, notFound, reauthRequired, unauthorized } from '../core/errors.ts';
import { logger } from '../core/logger.ts';
import { turns } from '../core/turns.ts';
import { db, ping, today, withScope } from '../db/db.ts';
import { audit } from '../services/audit.ts';
import * as oauth from '../mcp/oauth.ts';
import { bearer, mcpHandler, metadataRouter, oneMessage } from '../mcp/server.ts';
import { decideApproval } from '../services/approvals.ts';
import * as mail from '../services/email.ts';
import { loadPhoto, prepareUpload, type Upload } from '../services/files.ts';
import { pushPublicKey, sendTestPush } from '../services/push.ts';

declare module 'express-serve-static-core' {
  interface Request {
    ctx?: Ctx | undefined;
    sessionId?: string | undefined;
    arrivedAt: number;
    mfaSetupRequired?: boolean | undefined;
  }
}

const secure = (): boolean => config().APP_URL.startsWith('https://');
// __Host- needs https, which development on localhost doesn't have.
const cookieName = (n: string): string => (secure() ? `__Host-${n}` : n);
const readCookie = (req: Request, n: string): string | undefined => {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const at = part.indexOf('=');
    if (part.slice(0, at).trim() === cookieName(n)) return part.slice(at + 1).trim();
  }
  return undefined;
};
const setCookie = (res: Response, n: string, value: string, days: number): void => {
  res.cookie(cookieName(n), value, {
    httpOnly: true,
    secure: secure(),
    sameSite: 'lax',
    path: '/',
    maxAge: days * 86_400_000,
  });
};
/** By address unless `key` says otherwise: a person, or an address and the name it tries. */
const limiter = (
  limit: number,
  minutes: number,
  key?: (req: Request) => string,
  more: Partial<Options> = {},
): RequestHandler =>
  rateLimit({
    windowMs: minutes * 60_000,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    skip: () => config().NODE_ENV === 'test',
    ...more,
    ...(key ? { keyGenerator: key } : {}),
    handler: (_req, _res, next) =>
      next(new AppError(429, 'TOO_MANY_REQUESTS', 'Too many tries. Wait a few minutes, then try again.')),
  });

/**
 * Reads a body, then who is asking again if the request came a while ago: they were looked up before it was waited for,
 * and a sign-in that ended meanwhile must not finish what it began.
 */
const thenAgain =
  (read: RequestHandler, who: RequestHandler): RequestHandler =>
  (req, res, next) => {
    void read(req, res, (error?: unknown) => {
      if (error || Date.now() - req.arrivedAt < 1000) next(error);
      else Promise.resolve(who(req, res, next)).catch(next);
    });
  };

const parse = <T extends z.ZodType>(schema: T, value: unknown): z.output<T> => {
  const r = schema.safeParse(value);
  if (!r.success) throw invalid(`${r.error.issues[0]!.path.join('.') || 'The request'}: ${r.error.issues[0]!.message}`);
  return r.data;
};
const ctxOf = (req: Request): Ctx => {
  if (!req.ctx) throw unauthorized();
  return req.ctx;
};
const signedIn: RequestHandler = (req, _res, next) => {
  ctxOf(req);
  if (req.mfaSetupRequired)
    throw new AppError(403, 'MFA_SETUP_REQUIRED', 'Add a passkey or an authenticator app to continue.');
  next();
};
const recent: RequestHandler = (req, _res, next) => {
  if (!auth.recentlyReauthenticated(ctxOf(req))) throw reauthRequired();
  next();
};
const ownerOnly: RequestHandler = (req, _res, next) => {
  if (ctxOf(req).access.settings !== 'all') throw forbidden();
  next();
};

const username = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9._-]{3,64}$/, 'Use 3 to 64 letters, numbers, dots, dashes or underscores.');
const password = z.string().min(1).max(256),
  code = z.string().max(40).optional();
const passkeyAnswer = z.object({ challengeId: z.uuid(), response: z.looseObject({ id: z.string().max(2000) }) });
const name = (max: number) => z.string().trim().min(1).max(max);
const email = z.email().max(320);
const smtpSettings = z.strictObject({
  // A host name (Docker service names may have underscores) or an IP address.
  host: z
    .string()
    .trim()
    .min(1)
    .max(253)
    .regex(/^([A-Za-z0-9._-]+|\[?[0-9A-Fa-f:.]+\]?)$/, 'Use a host name or an IP address.'),
  port: z.number().int().min(1).max(65535),
  username: z.string().trim().max(320),
  password: z.string().max(1024).optional(),
  fromAddress: email,
  // The sender's name: one line, no control characters, which could add headers.
  fromName: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[^\p{Cc}]*$/u, 'Use plain text on one line.'),
});

export function createApp(): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config().TRUST_PROXY);
  app.use(
    pinoHttp({
      logger,
      genReqId: () => randomUUID(),
      autoLogging: { ignore: (req) => req.url === '/health' },
      // The path only: a query can hold a search or an OAuth code.
      serializers: {
        req: (r: { id: string; method: string; url: string }) => ({
          id: r.id,
          method: r.method,
          path: r.url.split('?')[0],
        }),
        res: (r: { statusCode: number }) => ({ status: r.statusCode }),
      },
    }),
  );
  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: false,
        directives: {
          defaultSrc: ["'none'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'"],
          imgSrc: ["'self'", 'data:', 'blob:'],
          fontSrc: ["'self'"],
          connectSrc: ["'self'"],
          manifestSrc: ["'self'"],
          workerSrc: ["'self'"],
          frameSrc: ["'self'"],
          baseUri: ["'none'"],
          formAction: ["'self'"],
          frameAncestors: ["'none'"],
          ...(secure() ? { upgradeInsecureRequests: [] } : {}),
        },
      },
      crossOriginEmbedderPolicy: false,
      referrerPolicy: { policy: 'no-referrer' },
      strictTransportSecurity: secure() ? { maxAge: 31_536_000, includeSubDomains: true } : false,
    }),
  );
  app.use((req, res, next) => {
    req.arrivedAt = Date.now();
    res.setHeader(
      'Permissions-Policy',
      'camera=(self), geolocation=(), microphone=(), payment=(), publickey-credentials-get=(self), publickey-credentials-create=(self)',
    );
    next();
  });
  app.get('/health', async (_req, res) => {
    try {
      await ping();
      res.json({ status: 'ok' });
    } catch {
      res.status(503).json({ status: 'unavailable' });
    }
  });

  // ── OAuth and MCP: bearer tokens, never cookies ──────────────────────────────────
  app.use(metadataRouter());
  const mcpPath = new URL(config().MCP_URL ?? '/mcp', config().APP_URL).pathname;
  app.use(
    mcpPath,
    limiter(600, 1),
    bearer(),
    thenAgain(express.json({ limit: '15mb' }), bearer()),
    oneMessage,
    mcpHandler(),
  );
  app.post('/oauth/register', limiter(20, 60), express.json({ limit: '20kb' }), async (req, res) => {
    res.status(201).json(await oauth.registerClient(req.body));
  });
  app.post(
    '/oauth/token',
    limiter(120, 5),
    express.urlencoded({ extended: false, limit: '10kb' }),
    async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.json(await oauth.exchangeToken(req.body));
    },
  );
  app.post(
    '/oauth/revoke',
    limiter(60, 5),
    express.urlencoded({ extended: false, limit: '10kb' }),
    async (req, res) => {
      await oauth.revokeToken((req.body as { token?: unknown } | undefined)?.token);
      res.status(200).end();
    },
  );

  // ── The web app's API: a session cookie, and proof the request came from our own page ──
  const api = express.Router();
  // Two ceilings on every request. By address first, before the session is looked up or the origin checked, so a flood
  // costs the database nothing; a household behind one address shares it. Then per person once signed in, so no one page,
  // script or stolen session can flood the server. Both are well above what the app sends.
  api.use(limiter(6000, 5));
  api.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  const whoAsks: RequestHandler = async (req, _res, next) => {
    const cookie = readCookie(req, 'lp_session');
    const found = cookie ? await auth.ctxForSession(cookie) : null;
    req.ctx = found?.ctx;
    req.sessionId = found?.ctx.session!.id;
    req.mfaSetupRequired = found?.mfaSetupRequired;
    next();
  };
  api.use(whoAsks);
  api.use((req, _res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (req.headers.origin !== new URL(config().APP_URL).origin)
        throw forbidden('This request came from another site.');
      if (req.sessionId && !sameText(String(req.headers['x-csrf-token'] ?? ''), auth.csrfToken(req.sessionId)))
        throw new AppError(403, 'CSRF', 'This page is out of date. Reload it and try again.');
    }
    next();
  });
  // The browser tests are one person doing in two minutes what a household does in days.
  const each = isProduction() ? 3000 : 6000;
  api.use(limiter(each, 5, (req) => (req.ctx ? `member:${req.ctx.memberId}` : ipKeyGenerator(req.ip ?? ''))));
  const json = thenAgain(express.json({ limit: '15mb' }), whoAsks),
    small = thenAgain(express.json({ limit: '100kb' }), whoAsks),
    guess = limiter(30, 15);
  // Wrong passwords for one name from one address stop here, well before the account itself waits. A right one doesn't
  // count, nor does one that only has its code or passkey still to come. While the account waits every try counts, right
  // or not: telling them apart here would show whoever is guessing that they had it.
  const nameGuess = limiter(
    5,
    15,
    (req) =>
      `${ipKeyGenerator(req.ip ?? '')}|${String((req.body as { username?: unknown } | undefined)?.username ?? '')
        .trim()
        .toLowerCase()}`,
    {
      skipSuccessfulRequests: true,
      requestWasSuccessful: (_req, res) => res.statusCode < 400 || !!res.locals['right'],
    },
  );
  // Signed-in steps count per person, so a household behind one address doesn't share them.
  const ownGuess = limiter(30, 15, (req) => (req.ctx ? `member:${req.ctx.memberId}` : ipKeyGenerator(req.ip ?? '')));
  /** One browser has one session: the one it had, whoever's that was, ends with its notifications. */
  const enter = async (req: Request, res: Response, s: auth.NewSession): Promise<void> => {
    await auth.signOut(readCookie(req, 'lp_session'));
    setCookie(res, 'lp_session', auth.sessionCookie(s.token), config().SESSION_DAYS);
    res.json({ csrf: s.csrf, mfaSetupRequired: s.mfaSetupRequired });
  };
  const agentOf = (req: Request): string | undefined => req.headers['user-agent'];

  api.get('/session', async (req, res) => {
    if (!req.ctx) {
      res.json({
        signedIn: false,
        needsSetup: await auth.needsSetup(),
        kids: await auth.kidsOnDevice(readCookie(req, 'lp_device')),
      });
      return;
    }
    const { ctx } = req;
    const me = await withScope({ kind: 'member', householdId: ctx.householdId, memberId: ctx.memberId }, async () => ({
      ...(await db()
        .selectFrom('members')
        .select(['tint', 'theme', 'menuOrder'])
        .where('id', '=', ctx.memberId)
        .executeTakeFirstOrThrow()),
      day: await today(),
      household: (await db().selectFrom('households').select('name').executeTakeFirstOrThrow()).name,
    }));
    res.json({
      signedIn: true,
      csrf: auth.csrfToken(req.sessionId!),
      mfaSetupRequired: req.mfaSetupRequired,
      member: {
        id: ctx.memberId,
        name: ctx.memberName,
        role: ctx.role,
        tint: me.tint,
        theme: me.theme,
        menuOrder: me.menuOrder,
      },
      access: ctx.access,
      today: me.day,
      household: me.household,
      mcpUrl: mcpUrl(),
    });
  });
  api.post('/setup', guess, small, async (req, res) =>
    enter(
      req,
      res,
      await auth.setup(
        parse(
          z.strictObject({
            code: z.string().max(100),
            household: name(100),
            timeZone,
            name: name(60),
            username,
            password,
          }),
          req.body,
        ),
        agentOf(req),
      ),
    ),
  );
  api.post('/sign-in/password', guess, small, nameGuess, async (req, res) => {
    const input = parse(z.strictObject({ username: z.string().max(100), password, code }), req.body);
    const session = await auth.signInWithPassword(input, agentOf(req)).catch((error: unknown) => {
      res.locals['right'] = error instanceof AppError && ['CODE_REQUIRED', 'PASSKEY_REQUIRED'].includes(error.code);
      throw error;
    });
    await enter(req, res, session);
  });
  api.post('/sign-in/passkey/options', guess, async (_req, res) => {
    res.json(await auth.passkeySignInOptions());
  });
  api.post('/sign-in/passkey', guess, small, async (req, res) =>
    enter(req, res, await auth.signInWithPasskey(parse(passkeyAnswer, req.body) as never, agentOf(req))),
  );
  api.post('/sign-in/pin', guess, small, async (req, res) => {
    const b = parse(z.strictObject({ memberId: z.uuid(), pin: z.string().max(20) }), req.body);
    await enter(req, res, await auth.signInWithPin(readCookie(req, 'lp_device'), b.memberId, b.pin, agentOf(req)));
  });
  api.post('/join', guess, small, async (req, res) =>
    enter(
      req,
      res,
      await auth.acceptInvite(
        parse(z.strictObject({ token: z.string().max(200), username, password }), req.body),
        agentOf(req),
      ),
    ),
  );
  api.post('/sign-out', async (req, res) => {
    // One that has ended already is signed out just as well.
    await auth.signOut(readCookie(req, 'lp_session'));
    res.clearCookie(cookieName('lp_session'), { path: '/', secure: secure(), httpOnly: true, sameSite: 'lax' });
    res.json({ ok: true });
  });

  // Reachable before a second factor is set up, since this is where one is set up.
  const ok =
    (fn: (req: Request) => Promise<unknown>): RequestHandler =>
    async (req, res) => {
      res.json((await fn(req)) ?? { ok: true });
    };
  api.get(
    '/security',
    ok((r) => auth.securityOverview(ctxOf(r))),
  );
  api.post(
    '/reauth/password',
    ownGuess,
    small,
    ok((r) => auth.reauthWithPassword(ctxOf(r), parse(z.strictObject({ password, code }), r.body))),
  );
  api.post(
    '/reauth/check',
    recent,
    ok(async () => undefined),
  );
  api.post(
    '/reauth/passkey/options',
    ownGuess,
    ok((r) => auth.passkeySignInOptions(ctxOf(r))),
  );
  api.post(
    '/reauth/passkey',
    ownGuess,
    small,
    ok((r) => auth.reauthWithPasskey(ctxOf(r), parse(passkeyAnswer, r.body) as never)),
  );
  api.post(
    '/security/totp',
    recent,
    ok((r) => auth.startTotp(ctxOf(r))),
  );
  api.post(
    '/security/totp/confirm',
    recent,
    ownGuess,
    small,
    ok((r) => auth.confirmTotp(ctxOf(r), parse(z.strictObject({ code: z.string().max(20) }), r.body).code)),
  );
  api.delete(
    '/security/totp',
    recent,
    ok((r) => auth.removeTotp(ctxOf(r))),
  );
  api.post(
    '/security/passkeys/options',
    recent,
    ok((r) => auth.passkeyRegistrationOptions(ctxOf(r))),
  );
  api.post(
    '/security/passkeys',
    recent,
    small,
    ok((r) => auth.registerPasskey(ctxOf(r), parse(passkeyAnswer.extend({ label: name(60) }), r.body) as never)),
  );
  api.delete(
    '/security/passkeys/:id',
    recent,
    ok((r) => auth.removePasskey(ctxOf(r), parse(z.uuid(), r.params['id']))),
  );
  api.post(
    '/security/password',
    recent,
    ownGuess,
    small,
    ok((r) => auth.changePassword(ctxOf(r), parse(z.strictObject({ password }), r.body).password)),
  );
  api.delete(
    '/security/sessions/:id',
    ok((r) => auth.revokeSession(ctxOf(r), parse(z.uuid(), r.params['id']))),
  );

  api.use(signedIn);
  api.post(
    '/members/:id/invite',
    recent,
    small,
    ok((r) =>
      auth.invite(
        ctxOf(r),
        parse(z.uuid(), r.params['id']),
        parse(z.strictObject({ replace: z.boolean().optional() }), r.body ?? {}).replace,
      ),
    ),
  );
  api.post(
    '/members/:id/invite/email',
    recent,
    small,
    ok((r) => {
      const b = parse(z.strictObject({ token: z.string().max(200), email }), r.body);
      return auth.emailInvite(ctxOf(r), parse(z.uuid(), r.params['id']), b.token, b.email);
    }),
  );
  api.post(
    '/members/:id/pin',
    recent,
    small,
    ok((r) =>
      auth.setKidPin(
        ctxOf(r),
        parse(z.uuid(), r.params['id']),
        parse(z.strictObject({ pin: z.string().max(20) }), r.body).pin,
      ),
    ),
  );
  api.post('/devices', recent, small, async (req, res) => {
    setCookie(
      res,
      'lp_device',
      await auth.approveDevice(ctxOf(req), parse(z.strictObject({ label: name(60) }), req.body).label),
      365,
    );
    res.json({ ok: true });
  });
  api.delete(
    '/devices/:id',
    ok((r) => auth.revokeDevice(ctxOf(r), parse(z.uuid(), r.params['id']))),
  );
  api.post(
    '/approvals/:id',
    small,
    ok((r) =>
      decideApproval(
        ctxOf(r),
        parse(z.uuid(), r.params['id']),
        parse(z.strictObject({ approve: z.boolean() }), r.body).approve,
      ),
    ),
  );
  api.post(
    '/oauth/describe',
    small,
    ok((r) => oauth.describeRequest(ctxOf(r), parse(oauth.authorizeParams, r.body))),
  );
  api.post(
    '/oauth/approve',
    recent,
    small,
    ok((r) => {
      const b = parse(
        z.strictObject({
          request: oauth.authorizeParams,
          scopes: z.array(z.string().max(60)).max(40),
          agentName: name(40),
        }),
        r.body,
      );
      return oauth.approveRequest(ctxOf(r), b.request, b.scopes, b.agentName);
    }),
  );
  api.post(
    '/oauth/decline',
    small,
    ok((r) => oauth.declineRequest(parse(oauth.authorizeParams, r.body))),
  );

  api.get(
    '/push-key',
    ok(async (r) => ({ key: await pushPublicKey(ctxOf(r).householdId) })),
  );
  // A route, not an action: it waits on the browser's push service, which no transaction may.
  api.post(
    '/push-test',
    limiter(20, 60, (req) => `member:${ctxOf(req).memberId}`),
    small,
    ok((r) => sendTestPush(ctxOf(r), parse(z.strictObject({ endpoint: z.string().max(2000) }), r.body).endpoint)),
  );
  api.post(
    '/actions/:name',
    json,
    ok((r) => runAction(registry, ctxOf(r), String(r.params['name']), r.body)),
  );
  const member = <T>(req: Request, fn: (ctx: Ctx) => Promise<T>): Promise<T> => {
    const ctx = ctxOf(req);
    return withScope({ kind: 'member', householdId: ctx.householdId, memberId: ctx.memberId }, () => fn(ctx));
  };
  /** A file's bytes as the body, up to the upload limit. */
  const rawBody = thenAgain(
    express.raw({ type: () => true, limit: config().MAX_UPLOAD_MB * 1024 * 1024, inflate: false }),
    whoAsks,
  );
  const tooMany = () => new AppError(429, 'TOO_MANY_REQUESTS', 'Too many files at once. Try again in a minute.');
  /**
   * Each file is held whole, so one person has only so many going at once: the rest wait, unread. A turn lasts until the
   * work is over and the answer has gone, even when whoever asked has left.
   */
  const turnsOf = (most: number) => {
    const take = turns(most, 100, tooMany);
    return (handler: (req: Request, res: Response) => Promise<unknown>): RequestHandler =>
      async (req, res) => {
        // One that left while who they are was looked up has closed already, and never says so again.
        if (res.closed) return;
        const closed = new Promise<void>((done) => res.once('close', done));
        const free = await take(ctxOf(req).memberId, (leave) => void closed.then(leave));
        try {
          await handler(req, res);
        } finally {
          void closed.then(free);
        }
      };
  };
  /** express.raw gives a Buffer; anything else (an array, a parsed object) is refused, and the bytes are copied out. */
  const bodyBytes = (req: Request): Buffer => {
    const body: unknown = req.body;
    if (!Buffer.isBuffer(body) || Array.isArray(body)) throw invalid('That file is empty.');
    return Buffer.from(body);
  };
  const uploads = turnsOf(3),
    downloads = turnsOf(4);
  /** A file sent as the body. `open` checks and prepares it, once what was asked for is known to be allowed. */
  const upload = (fn: (req: Request, open: () => Promise<Upload>) => Promise<unknown>): RequestHandler =>
    uploads(async (req, res) => {
      await new Promise<void>((done, fail) => rawBody(req, res, (e?: unknown) => (e ? fail(e as Error) : done())));
      res.json(await fn(req, () => prepareUpload(ctxOf(req), bodyBytes(req))));
    });
  api.post(
    '/files',
    upload(async (r, open) => {
      const q = parse(
        z.strictObject({
          name: name(200),
          kind: z.enum([...FILE_KINDS, 'id']).optional(),
          forType: z.enum(OWNER_TYPES).optional(),
          forId: z.uuid().optional(),
          folderId: z.uuid().optional(),
          identityDocumentId: z.uuid().optional(),
          expiresOn: date.optional(),
          visibility: z.enum(['everyone', 'adults', 'only_me']).optional(),
        }),
        r.query,
      );
      const file = await open();
      return member(r, (ctx) =>
        addDocument(ctx, { ...q, for: q.forType && q.forId ? { type: q.forType, id: q.forId } : undefined }, file),
      );
    }),
  );
  /** A file as bytes: shown in the page when asked and safe to, else downloaded, sandboxed either way. */
  const sendFile = (req: Request, res: Response, d: { name: string; mime: string; bytes: Buffer }): void => {
    const inline =
      req.query['view'] !== undefined && ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'].includes(d.mime);
    res.setHeader('Content-Type', d.mime);
    res.setHeader(
      'Content-Disposition',
      `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(d.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`,
    );
    // Chrome won't show a PDF in a sandboxed page, so a PDF shown here gets no sandbox: the browser's viewer runs it, and the
    // policy still lets it load nothing and run no script of ours. Everything else, and every download, stays sandboxed.
    res.setHeader(
      'Content-Security-Policy',
      inline && d.mime === 'application/pdf'
        ? "default-src 'none'; object-src 'none'; frame-ancestors 'self'"
        : "default-src 'none'; style-src 'unsafe-inline'; sandbox; frame-ancestors 'self'",
    );
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    // The whole file is held until it is read, so one nobody goes on reading is dropped.
    res.setTimeout(60_000, () => res.destroy());
    res.end(d.bytes);
  };
  api.get(
    '/files/:id',
    downloads(async (req, res) =>
      sendFile(req, res, await member(req, (ctx) => readDocument(ctx, parse(z.uuid(), req.params['id'])))),
    ),
  );
  // Health reports and scans: filed in Documents, in the person's Health folder, and shown by Health's rules.
  api.post(
    '/health-files',
    upload(async (r, open) => {
      // A query string carries the records as one list each of ids: ?testId=…&visitId=…
      const ids = z.union([z.uuid(), z.array(z.uuid()).max(50)]).optional();
      const q = parse(
        healthDocumentInput.omit({ isPrimary: true, records: true }).extend({
          isPrimary: z.enum(['true', 'false']).optional(),
          testId: ids,
          visitId: ids,
          medicationCourseId: ids,
          visionPrescriptionId: ids,
        }),
        r.query,
      );
      requireAccess(ctxOf(r), 'health', 'change');
      const file = await open();
      const { isPrimary, testId, visitId, medicationCourseId, visionPrescriptionId, ...meta } = q;
      const all = (type: FileRecord['type'], v: string | string[] | undefined) =>
        (v === undefined ? [] : [v].flat()).map((x) => ({ type, id: x }));
      const records = [
        ...all('test', testId),
        ...all('visit', visitId),
        ...all('course', medicationCourseId),
        ...all('vision', visionPrescriptionId),
      ];
      return member(r, (ctx) =>
        addHealthDocument(ctx, { ...meta, records, ...(isPrimary ? { isPrimary: isPrimary === 'true' } : {}) }, file),
      );
    }),
  );
  // One side of an insurance card, as a photo.
  api.post(
    '/insurance-cards/:id/:side',
    upload(async (r, open) => {
      const p = parse(z.strictObject({ id: z.uuid(), side: z.enum(['front', 'back']) }), r.params),
        q = parse(z.strictObject({ name: name(200) }), r.query);
      requireAccess(ctxOf(r), 'health', 'change');
      const file = await open();
      return member(r, (ctx) => setCardPhoto(ctx, p.id, p.side, q.name, file));
    }),
  );
  api.get(
    '/health-files/:id',
    downloads(async (req, res) =>
      sendFile(req, res, await member(req, (ctx) => readHealthDocument(ctx, parse(z.uuid(), req.params['id'])))),
    ),
  );
  /** A contact's photo, or a car's, by its row's key: what the policies let this person see. */
  const photoOf =
    (table: 'contacts' | 'autos'): RequestHandler =>
    async (req, res) => {
      const key = await member(
        req,
        async () =>
          (
            await db()
              .selectFrom(table)
              .select('photoKey')
              .where('id', '=', parse(z.uuid(), req.params['id']))
              .where('deletedAt', 'is', null)
              .executeTakeFirst()
          )?.photoKey,
      );
      if (!key) throw notFound('photo');
      res.setHeader('Content-Type', 'image/webp');
      // Asked for again each time, so a new photo shows at once and none outlives a sign-out; answered without it when unchanged.
      const etag = `"${createHash('sha256').update(key).digest('base64url').slice(0, 22)}"`;
      res.setHeader('Cache-Control', 'private, no-cache');
      res.setHeader('ETag', etag);
      if (req.headers['if-none-match'] === etag) {
        res.status(304).end();
        return;
      }
      res.end(await loadPhoto(key, req.query['size'] === 'small' ? 'small' : 'large'));
    };
  api.get('/contacts/:id/photo', photoOf('contacts'));
  api.get('/autos/:id/photo', photoOf('autos'));

  // ── Backups: the Owner's alone ───────────────────────────────────────────────────
  const b = express.Router();
  b.use(ownerOnly);
  const file = (r: Request): string => backups.backupPath(String(r.params['file']));
  const fileKey = (r: Request): Buffer =>
    Buffer.from(parse(z.strictObject({ fileKey: z.base64().length(24) }), r.body).fileKey, 'base64');
  b.get(
    '/',
    ok(async (r) => ({
      backups: await backups.listBackups(ctxOf(r).householdId),
      keys: await backups.listRecipients(ctxOf(r).householdId),
      oneDrive: await onedrive.oneDriveStatus(ctxOf(r).householdId),
      keepDays: config().BACKUP_KEEP_DAYS,
    })),
  );
  b.post(
    '/',
    ok((r) => makeBackup(ctxOf(r))),
  );
  b.post(
    '/keys',
    recent,
    small,
    ok((r) =>
      backups.addRecipient(
        ctxOf(r),
        parse(z.strictObject({ recipient: z.string().max(5000), label: name(60) }), r.body),
      ),
    ),
  );
  b.delete(
    '/keys/:id',
    recent,
    ok((r) => backups.removeRecipient(ctxOf(r), parse(z.uuid(), r.params['id']))),
  );
  b.put(
    '/onedrive/app',
    recent,
    small,
    ok((r) =>
      onedrive.saveApp(
        ctxOf(r),
        parse(z.strictObject({ clientId: z.uuid(), clientSecret: z.string().max(200).optional() }), r.body),
      ),
    ),
  );
  b.post(
    '/onedrive/connect',
    recent,
    ok(async (r) => ({ url: await onedrive.authorizationUrl(ctxOf(r)) })),
  );
  b.get('/onedrive/callback', async (req, res) => {
    const q = z.object({ code: z.string().max(4000), state: z.string().max(200) }).safeParse(req.query);
    let outcome = 'declined';
    if (q.success)
      outcome = await onedrive.finishConnecting(ctxOf(req), q.data.code, q.data.state).then(
        () => 'connected',
        (err: unknown) => {
          logger.warn({ err }, 'OneDrive did not connect');
          return 'failed';
        },
      );
    res.redirect(`/settings/backups?onedrive=${outcome}`);
  });
  b.put(
    '/onedrive',
    small,
    ok((r) => onedrive.setAutoSync(ctxOf(r), parse(z.strictObject({ autoSync: z.boolean() }), r.body).autoSync)),
  );
  b.post(
    '/onedrive/copy',
    ok((r) => onedrive.copyMissing(ctxOf(r).householdId)),
  );
  b.delete(
    '/onedrive',
    recent,
    ok((r) => onedrive.disconnect(ctxOf(r))),
  );
  // Copies in S3. The worker makes them, so it is asked for all of it.
  const s3 = s3Commands;
  b.get(
    '/s3/status',
    ok((r) => askS3(ctxOf(r), 'status')),
  );
  b.get(
    '/s3/files',
    ok((r) => askS3(ctxOf(r), 'files')),
  );
  b.post(
    '/s3/certificate',
    recent,
    small,
    ok((r) => askS3(ctxOf(r), 'certificate', parse(s3.certificate.input, r.body))),
  );
  b.get(
    '/s3/template',
    ok((r) => askS3(ctxOf(r), 'template')),
  );
  b.put(
    '/s3/config',
    recent,
    small,
    ok((r) => askS3(ctxOf(r), 'connect', parse(s3.connect.input, r.body))),
  );
  b.post(
    '/s3/settings',
    small,
    ok((r) => askS3(ctxOf(r), 'settings', parse(s3.settings.input, r.body))),
  );
  b.post(
    '/s3/copy',
    ok((r) => askS3(ctxOf(r), 'copy')),
  );
  b.delete(
    '/s3/config',
    recent,
    ok((r) => askS3(ctxOf(r), 'disconnect')),
  );
  b.get(
    '/:file/header',
    ok(async (r) => ({ header: (await readAgeHeader(file(r))).toString('base64') })),
  );
  b.get('/:file/download', recent, async (req, res, next) => {
    const path = file(req),
      ctx = ctxOf(req);
    await withScope({ kind: 'system', householdId: ctx.householdId }, () =>
      audit('backup.downloaded', ctx, { fileName: String(req.params['file']) }),
    );
    res.download(path, (err) => {
      if (err && !res.headersSent) next(notFound('backup'));
    });
  });
  b.post(
    '/:file/verify',
    small,
    ok((r) => {
      file(r);
      return checkBackup(ctxOf(r), String(r.params['file']), fileKey(r));
    }),
  );
  // A restore is a command on the server (docs/backups.md): it needs the owner's password, which this process never has.
  b.delete(
    '/:file',
    recent,
    ok((r) => backups.deleteBackup(ctxOf(r), String(r.params['file']))),
  );
  api.use('/backups', b);

  // ── Email: the Owner's settings, and a test ──────────────────────────────────────────
  const m = express.Router();
  m.use(ownerOnly);
  m.get(
    '/',
    ok((r) => mail.emailStatus(ctxOf(r).householdId)),
  );
  m.put(
    '/',
    recent,
    small,
    ok((r) => mail.saveEmailSettings(ctxOf(r), parse(smtpSettings, r.body))),
  );
  m.delete(
    '/',
    recent,
    ok((r) => mail.removeEmailSettings(ctxOf(r))),
  );
  m.post(
    '/test',
    small,
    ok((r) => mail.sendTestEmail(ctxOf(r), parse(z.strictObject({ email }), r.body).email)),
  );
  api.use('/email', m);

  // ── Home Assistant: the Owner's connection, and what whoever keeps the cars reads through it ─
  const ha = express.Router();
  ha.get(
    '/',
    ownerOnly,
    ok((r) => homeAssistant.status(ctxOf(r).householdId)),
  );
  ha.put(
    '/',
    ownerOnly,
    recent,
    small,
    ok((r) =>
      homeAssistant.save(
        ctxOf(r),
        parse(
          z.strictObject({
            url: z.string().trim().min(1).max(500),
            // One line of a header: a token pasted with anything else in it is refused here.
            token: z
              .string()
              .trim()
              .regex(/^[A-Za-z0-9._~+/=-]{1,2000}$/, 'Paste the whole token, and nothing else.')
              .optional(),
          }),
          r.body,
        ),
      ),
    ),
  );
  ha.delete(
    '/',
    ownerOnly,
    recent,
    ok((r) => homeAssistant.remove(ctxOf(r))),
  );
  ha.get(
    '/odometers',
    ok((r) => homeAssistant.odometers(ctxOf(r))),
  );
  ha.post(
    '/cars/:id/read',
    ok((r) => homeAssistant.readNow(ctxOf(r), parse(z.uuid(), r.params['id']))),
  );
  api.use('/home-assistant', ha);
  /** What a person does with a tracker of theirs once it is connected, the same for each. */
  function connectionRoutes(
    r: express.Router,
    t: Pick<typeof whoop, 'syncNow' | 'setVisibility' | 'setSchedule' | 'disconnect'>,
  ): void {
    r.post(
      '/sync',
      ok((q) => t.syncNow(ctxOf(q))),
    );
    r.put(
      '/visibility',
      small,
      ok((q) =>
        t.setVisibility(
          ctxOf(q),
          parse(z.strictObject({ visibility: z.enum(['only_me', 'person_and_adults', 'adults', 'everyone']) }), q.body)
            .visibility,
        ),
      ),
    );
    r.put(
      '/schedule',
      small,
      ok((q) =>
        t.setSchedule(
          ctxOf(q),
          parse(
            z.strictObject({
              everyMinutes: z.literal([...SYNC_EVERY]).nullable(),
              times: z
                .array(z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a time such as 07:00.'))
                .max(SYNC_TIMES_MAX),
            }),
            q.body,
          ),
        ),
      ),
    );
    r.delete(
      '/',
      recent,
      ok((q) => t.disconnect(ctxOf(q))),
    );
  }

  // ── Trackers a person signs in to: the Owner's app registration, and each person's own connection ──
  for (const { path, name, t, page } of [
    { path: 'whoop', name: 'Whoop', t: whoop, page: '/fitness' },
    { path: 'withings', name: 'Withings', t: withings, page: '/fitness/body' },
  ]) {
    const w = express.Router();
    w.get(
      '/app',
      ownerOnly,
      ok((r) => t.appStatus(ctxOf(r).householdId)),
    );
    w.put(
      '/app',
      ownerOnly,
      recent,
      small,
      ok((r) =>
        t.saveApp(
          ctxOf(r),
          parse(
            z.strictObject({
              clientId: z
                .string()
                .trim()
                .regex(/^[A-Za-z0-9._-]{1,200}$/, `Use the client ID from the ${name} app.`),
              clientSecret: z.string().trim().min(1).max(500).optional(),
            }),
            r.body,
          ),
        ),
      ),
    );
    w.get(
      '/',
      ok((r) => t.myStatus(ctxOf(r))),
    );
    w.post(
      '/connect',
      recent,
      ok(async (r) => ({ url: await t.authorizationUrl(ctxOf(r)) })),
    );
    w.get('/callback', async (req, res) => {
      const q = z.object({ code: z.string().max(4000), state: z.string().max(200) }).safeParse(req.query);
      let outcome = req.ctx ? 'declined' : 'failed';
      if (q.success && req.ctx)
        outcome = await t.finishConnecting(req.ctx, q.data.code, q.data.state).then(
          () => 'connected',
          (err: unknown) => {
            logger.warn({ err }, `${name} did not connect`);
            return err instanceof AppError && err.code === `${path.toUpperCase()}_TAKEN` ? 'taken' : 'failed';
          },
        );
      res.redirect(`${page}?${path}=${outcome}`);
    });
    connectionRoutes(w, t);
    api.use(`/${path}`, w);
  }

  // ── Hevy: each person's own connection, with the key Hevy gives them ───────────────────
  const hv = express.Router();
  hv.get(
    '/',
    ok((r) => hevy.myStatus(ctxOf(r))),
  );
  hv.post(
    '/connect',
    recent,
    small,
    ok((r) =>
      hevy.connect(
        ctxOf(r),
        parse(
          z.strictObject({
            key: z
              .string()
              .trim()
              .regex(/^[A-Za-z0-9._-]{8,200}$/, 'Paste the API key from Hevy’s developer settings.'),
          }),
          r.body,
        ).key,
      ),
    ),
  );
  connectionRoutes(hv, hevy);
  api.use('/hevy', hv);
  api.use(() => {
    throw new AppError(404, 'NOT_FOUND', 'There is nothing here.');
  });
  app.use('/api', api);

  // ── The web app ──────────────────────────────────────────────────────────────────
  const web = resolve(import.meta.dirname, '../../../web/dist');
  if (existsSync(web)) {
    app.use('/assets', express.static(join(web, 'assets'), { immutable: true, maxAge: '1y', fallthrough: false }));
    app.use(
      express.static(web, {
        index: false,
        setHeaders: (res) => {
          res.setHeader('Cache-Control', 'no-cache');
        },
      }),
    );
    app.get('/{*path}', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(join(web, 'index.html'));
    });
  }
  app.use((error: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    const requestId = String(req.id),
      status = (error as { status?: unknown }).status;
    if (error instanceof oauth.OAuthProblem) {
      res.status(error.status).json({ error: error.code, error_description: error.message });
      return;
    }
    if (error instanceof AppError) {
      res.status(error.status).json({ error: error.message, code: error.code, requestId, ...(error.details ?? {}) });
      return;
    }
    if (status === 413) {
      res
        .status(413)
        .json({ error: `Files can be up to ${config().MAX_UPLOAD_MB} MB.`, code: 'FILE_TOO_LARGE', requestId });
      return;
    }
    if (typeof status === 'number' && status >= 400 && status < 500) {
      res.status(status).json({ error: 'That request could not be read.', code: 'BAD_REQUEST', requestId });
      return;
    }
    req.log.error({ err: error }, 'Request failed');
    res.status(500).json({ error: 'Something went wrong on the server. Try again.', code: 'INTERNAL', requestId });
  });
  return app;
}
