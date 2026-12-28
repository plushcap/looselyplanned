import {
  X509Certificate,
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  type KeyObject,
} from 'node:crypto';
import { z } from 'zod';

/**
 * Signing in to AWS as an IAM role from outside AWS, with IAM Roles Anywhere: this server
 * proves who it is with a certificate's private key, and gets the role's credentials for an
 * hour. No AWS access key is stored. The role trusts the certificate authority given to AWS as
 * a trust anchor.
 *
 * The keys are ML-DSA-65, which IAM Roles Anywhere takes since March 2026 and a quantum computer doesn't break.
 */

/** The certificate's lifetime. Its page shows when it ends, and a new one can be made at any time. */
const CERTIFICATE_YEARS = 5;
/** A certificate starts a little before now, for a clock that runs ahead of AWS's. */
const CLOCK_SKEW_MS = 60 * 60 * 1000;

/** The role credentials' lifetime: AWS's shortest default maximum for a role. */
const SESSION_SECONDS = 60 * 60;
const REQUEST_TIMEOUT_MS = 30_000;

/** What this server signs in to AWS with. */
export interface ClientIdentity {
  /** Its certificate (PEM): sent with each sign-in, not a secret. */
  certificate: string;
  /** The certificate's private key (PKCS #8 PEM): a secret. */
  privateKey: string;
}

export interface NewClientIdentity extends ClientIdentity {
  /** The authority that issued it (PEM), for the trust anchor in AWS. */
  authority: string;
}

// ── X.509, in DER ────────────────────────────────────────────────────────────────────
// The two certificates below have one fixed shape, so they are written here. The usual library can't be used beside
// the passkey library's own copy of it: they share one global registry, and the second loaded breaks.
const der = (tag: number, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts),
    size: number[] = [];
  for (let n = body.length; n; n >>>= 8) size.unshift(n & 0xff);
  return Buffer.concat([
    Buffer.from(body.length < 0x80 ? [tag, body.length] : [tag, 0x80 | size.length, ...size]),
    body,
  ]);
};
const seq = (...parts: Buffer[]) => der(0x30, ...parts),
  hex = (text: string) => Buffer.from(text, 'hex');
/** ML-DSA-65 as an algorithm: its OID (2.16.840.1.101.3.4.3.18), and no parameters. */
const ML_DSA_65 = seq(der(0x06, hex('608648016503040312')));
/** The common name (2.5.4.3) alone. */
const nameOf = (cn: string) => seq(der(0x31, seq(der(0x06, hex('550403')), der(0x0c, Buffer.from(cn)))));
/** UTCTime until 2050, then GeneralizedTime. */
const timeOf = (d: Date): Buffer => {
  const text = d.toISOString().replace(/[-:T]|\.\d{3}/g, '');
  return d.getUTCFullYear() < 2050 ? der(0x17, Buffer.from(text.slice(2))) : der(0x18, Buffer.from(text));
};
/** An extension of 2.5.29, by its last number. */
const extension = (id: number, critical: boolean, value: Buffer) =>
  seq(der(0x06, Buffer.from([0x55, 0x1d, id])), ...(critical ? [der(0x01, hex('ff'))] : []), der(0x04, value));
/** A key's identifier: the first 20 bytes of its SHA-256. */
const keyId = (key: KeyObject) =>
  createHash('sha256')
    .update(key.export({ type: 'spki', format: 'der' }))
    .digest()
    .subarray(0, 20);
/** A positive number of 16 bytes: the first is 0x40 to 0x7f. */
const serialNumber = () => {
  const bytes = randomBytes(16);
  bytes[0] = (bytes[0]! & 0x3f) | 0x40;
  return der(0x02, bytes);
};
function issue(c: {
  subject: string;
  issuer: string;
  from: Date;
  until: Date;
  publicKey: KeyObject;
  signingKey: KeyObject;
  extensions: Buffer[];
}): string {
  const body = seq(
    der(0xa0, der(0x02, hex('02'))), // Version 3.
    serialNumber(),
    ML_DSA_65,
    nameOf(c.issuer),
    seq(timeOf(c.from), timeOf(c.until)),
    nameOf(c.subject),
    c.publicKey.export({ type: 'spki', format: 'der' }),
    der(0xa3, seq(...c.extensions)),
  );
  // A bit string starts with its number of unused bits.
  return new X509Certificate(seq(body, ML_DSA_65, der(0x03, hex('00'), sign(null, body, c.signingKey)))).toString();
}

/**
 * A new certificate for this server, and the authority that issued it. The authority's own
 * private key is never returned or stored, so it can issue no other: trusting it in AWS trusts
 * this one certificate.
 */
export function createClientIdentity(commonName: string): NewClientIdentity {
  const authority = generateKeyPairSync('ml-dsa-65'),
    own = generateKeyPairSync('ml-dsa-65');
  const from = new Date(Date.now() - CLOCK_SKEW_MS),
    until = new Date(from);
  until.setUTCFullYear(until.getUTCFullYear() + CERTIFICATE_YEARS);
  const issuer = `${commonName} authority`,
    shared = { issuer, from, until, signingKey: authority.privateKey };
  return {
    authority: issue({
      ...shared,
      subject: issuer,
      publicKey: authority.publicKey,
      extensions: [
        extension(0x13, true, seq(der(0x01, hex('ff')), der(0x02, hex('00')))), // An authority, with none below it.
        extension(0x0f, true, der(0x03, hex('0106'))), // Signs certificates and revocation lists.
        extension(0x0e, false, der(0x04, keyId(authority.publicKey))),
      ],
    }),
    certificate: issue({
      ...shared,
      subject: commonName,
      publicKey: own.publicKey,
      extensions: [
        extension(0x13, true, seq()), // Not an authority.
        extension(0x0f, true, der(0x03, hex('0780'))), // Signs data.
        extension(0x23, false, seq(der(0x80, keyId(authority.publicKey)))),
      ],
    }),
    privateKey: own.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

/** When a certificate stops working. */
export function certificateExpiry(certificate: string): Date {
  return new Date(new X509Certificate(certificate).validTo);
}

/** What a sign-in names in AWS. */
export interface RoleTarget {
  trustAnchorArn: string;
  profileArn: string;
  roleArn: string;
}

export interface RoleCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  expiration: Date;
}

/** AWS refused a sign-in. Its own text is for the log, never for an answer. */
export class RoleSessionError extends Error {
  readonly status: number;
  /** AWS's error name, such as AccessDeniedException. */
  readonly awsCode: string;
  constructor(status: number, awsCode: string, awsMessage: string) {
    super(`IAM Roles Anywhere answered ${status} ${awsCode}: ${awsMessage}`);
    this.name = 'RoleSessionError';
    this.status = status;
    this.awsCode = awsCode;
  }
}

const createSessionAnswer = z.object({
  credentialSet: z
    .array(
      z.object({
        credentials: z.object({
          accessKeyId: z.string().min(1),
          secretAccessKey: z.string().min(1),
          sessionToken: z.string().min(1),
          expiration: z.iso.datetime({ offset: true }),
        }),
      }),
    )
    .min(1),
});

/** The region an ARN names (its fourth part). */
export function arnRegion(arn: string): string {
  return arn.split(':')[3] ?? '';
}

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * The headers of a CreateSession request, signed as IAM Roles Anywhere asks: AWS Signature
 * Version 4 with the certificate's key in place of a secret key, and its serial number in place
 * of an access key id.
 * https://docs.aws.amazon.com/rolesanywhere/latest/userguide/authentication-sign-process.html
 */
export function signCreateSession(
  request: { host: string; region: string; body: string; now: Date },
  identity: ClientIdentity,
): Record<string, string> {
  const certificate = new X509Certificate(identity.certificate);
  const amzDate = request.now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const scope = `${amzDate.slice(0, 8)}/${request.region}/rolesanywhere/aws4_request`;
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    host: request.host,
    'x-amz-date': amzDate,
    'x-amz-x509': certificate.raw.toString('base64'),
  };
  // Already in the order of their names, as the canonical request needs them.
  const signedHeaders = Object.keys(headers).join(';');
  const canonical = [
    'POST',
    '/sessions',
    '',
    ...Object.entries(headers).map(([name, value]) => `${name}:${value}`),
    '',
    signedHeaders,
    sha256(request.body),
  ].join('\n');
  const algorithm = 'AWS4-X509-MLDSA';
  const signature = sign(
    null,
    Buffer.from([algorithm, amzDate, scope, sha256(canonical)].join('\n')),
    createPrivateKey(identity.privateKey),
  );
  const serial = BigInt(`0x${certificate.serialNumber}`).toString(10);
  return {
    ...headers,
    authorization: `${algorithm} Credential=${serial}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature.toString('hex')}`,
  };
}

/** AWS's name and text for an error answer, whichever way it gave them. */
async function readRefusal(response: Response): Promise<RoleSessionError> {
  const text = await response.text().catch(() => '');
  let message = '';
  try {
    const body: unknown = JSON.parse(text);
    if (body && typeof body === 'object' && 'message' in body) message = String(body.message);
  } catch {
    // Not JSON (a proxy's page): the status says enough.
  }
  const code = (response.headers.get('x-amzn-errortype') ?? '').split(':')[0] || 'UnknownError';
  return new RoleSessionError(response.status, code.slice(0, 100), message.slice(0, 500));
}

/**
 * Sign in to AWS as `target`'s role, for an hour.
 * @param options.endpoint where Roles Anywhere is: AWS's in the trust anchor's region, or a test's stand-in.
 */
export async function createRoleSession(
  target: RoleTarget,
  identity: ClientIdentity,
  options: { endpoint?: string | undefined; signal?: AbortSignal | undefined } = {},
): Promise<RoleCredentials> {
  const region = arnRegion(target.trustAnchorArn);
  const url = new URL('/sessions', options.endpoint ?? `https://rolesanywhere.${region}.amazonaws.com`);
  const { trustAnchorArn, profileArn, roleArn } = target;
  const body = JSON.stringify({ durationSeconds: SESSION_SECONDS, trustAnchorArn, profileArn, roleArn });
  const { host, ...headers } = signCreateSession({ host: url.host, region, body, now: new Date() }, identity);
  void host; // Signed, but fetch sets it itself, from the URL.
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body,
    redirect: 'error',
    signal: AbortSignal.any([AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...(options.signal ? [options.signal] : [])]),
  });
  if (!response.ok) throw await readRefusal(response);
  const answer = createSessionAnswer.safeParse(await response.json());
  const credentials = answer.data?.credentialSet[0]?.credentials;
  if (!credentials) throw new Error('IAM Roles Anywhere answered without credentials');
  return { ...credentials, expiration: new Date(credentials.expiration) };
}
