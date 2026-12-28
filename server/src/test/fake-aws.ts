import { X509Certificate, createHash, verify } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

/** One CreateSession this stand-in was sent. */
export interface SeenSession {
  body: Record<string, unknown>;
  certificate: X509Certificate;
}

export interface FakeAws {
  endpoints: { rolesAnywhere: string; s3: string };
  /** The authority the trust anchor has (PEM): a certificate from another is refused, as AWS does. */
  authority: string;
  sessions: SeenSession[];
  /** The bucket's objects, by key. */
  objects: Map<string, Buffer>;
  /** Refuse every PUT of a key that includes this. */
  refusePut: string | null;
  /** Called at the start of every PUT, to hold it up or see it. */
  onPut: ((key: string) => Promise<void> | void) | null;
  /** Called at the start of every list, the same way. */
  onList: (() => Promise<void> | void) | null;
  bucket: string;
  multipartUploads: number;
  /** Requests that ended before all of their body came. */
  cutShort: number;
  /** Read bodies slowly: this many ms after each chunk. */
  slowBody: number;
  /** Uploads in parts given up on. */
  abortedUploads: number;
  close(): Promise<void>;
}

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

/**
 * What IAM Roles Anywhere checks of a CreateSession request, worked out from the request as it
 * arrived and AWS's description of the signing process, not from the code that signs it.
 */
function sessionProblem(req: http.IncomingMessage, body: Buffer, authority: string): string | null {
  const match =
    /^AWS4-X509-MLDSA Credential=(\d+)\/(\d{8})\/([a-z0-9-]+)\/rolesanywhere\/aws4_request, SignedHeaders=([a-z0-9;-]+), Signature=([0-9a-f]+)$/.exec(
      req.headers.authorization ?? '',
    );
  if (!match) return 'The Authorization header is malformed';
  const [, serial, day, region, signedHeaders, signature] = match as unknown as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  for (const header of ['host', 'x-amz-date', 'x-amz-x509']) {
    if (!signedHeaders.split(';').includes(header)) return `${header} is not signed`;
  }
  const certificate = new X509Certificate(Buffer.from(String(req.headers['x-amz-x509']), 'base64'));
  const anchor = new X509Certificate(authority);
  if (!certificate.checkIssued(anchor) || !certificate.verify(anchor.publicKey) || certificate.ca || !anchor.ca)
    return 'Untrusted certificate';
  if (BigInt(`0x${certificate.serialNumber}`).toString() !== serial)
    return 'The serial number is not the certificate’s';
  const date = String(req.headers['x-amz-date']);
  if (!/^\d{8}T\d{6}Z$/.test(date) || !date.startsWith(day)) return 'The date is malformed';
  // The ARNs may be in the body or, as AWS's own client sends them, in the query (sorted and encoded already).
  const [uri, query = ''] = (req.url ?? '').split('?');
  const canonical = [
    req.method,
    uri,
    query,
    ...signedHeaders.split(';').map((h) => `${h}:${String(req.headers[h]).trim()}`),
    '',
    signedHeaders,
    sha256(body),
  ].join('\n');
  const toSign = `AWS4-X509-MLDSA\n${date}\n${day}/${region}/rolesanywhere/aws4_request\n${sha256(canonical)}`;
  return verify(null, Buffer.from(toSign), certificate.publicKey, Buffer.from(signature, 'hex'))
    ? null
    : 'The signature does not match';
}

/** The object's bytes from a body the SDK may have sent in signed or checksummed chunks (aws-chunked). */
function unchunk(req: http.IncomingMessage, body: Buffer): Buffer {
  if (!String(req.headers['content-encoding'] ?? '').includes('aws-chunked')) return body;
  const parts: Buffer[] = [];
  for (let at = 0; at < body.length;) {
    const lineEnd = body.indexOf('\r\n', at);
    const size = Number.parseInt(body.subarray(at, lineEnd).toString().split(';')[0]!, 16);
    if (!size) break;
    parts.push(body.subarray(lineEnd + 2, lineEnd + 2 + size));
    at = lineEnd + 2 + size + 2;
  }
  return Buffer.concat(parts);
}

/**
 * A local stand-in for the two AWS services S3 copies use: IAM Roles Anywhere's CreateSession,
 * which checks the certificate and the signature, and enough of S3 to list a bucket (two keys a
 * page) and put objects, whole or in parts, for requests that carry the session's credentials.
 */
export async function startFakeAws(): Promise<FakeAws> {
  const parts = new Map<string, Map<number, Buffer>>();
  const aws: FakeAws = {
    endpoints: { rolesAnywhere: '', s3: '' },
    authority: '',
    sessions: [],
    objects: new Map(),
    refusePut: null,
    onPut: null,
    onList: null,
    bucket: 'backups-test',
    multipartUploads: 0,
    abortedUploads: 0,
    cutShort: 0,
    slowBody: 0,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
  const server = http.createServer({ maxHeaderSize: 65_536 }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      if (aws.slowBody) {
        req.pause();
        setTimeout(() => req.resume(), aws.slowBody);
      }
    });
    req.on('close', () => {
      if (!req.complete) aws.cutShort++;
    });
    req.on('end', () => void answer(req, res, Buffer.concat(chunks)));
  });

  const xml = (res: http.ServerResponse, status: number, body: string, headers: Record<string, string> = {}) =>
    res
      .writeHead(status, { 'content-type': 'application/xml', ...headers })
      .end(`<?xml version="1.0" encoding="UTF-8"?>${body}`);
  const s3Error = (res: http.ServerResponse, status: number, code: string) =>
    xml(
      res,
      status,
      `<Error><Code>${code}</Code><Message>AWS internal text</Message><Token-0>made-up-session-token</Token-0></Error>`,
    );

  /** The role's policy (backup/s3-template.ts) and S3 itself: an object only where there is none, asked for so. */
  const refusedObject = (req: http.IncomingMessage, res: http.ServerResponse, key: string): boolean => {
    if (req.headers['if-none-match'] !== '*') s3Error(res, 403, 'AccessDenied');
    else if (aws.objects.has(key)) s3Error(res, 412, 'PreconditionFailed');
    else return false;
    return true;
  };

  async function answer(req: http.IncomingMessage, res: http.ServerResponse, raw: Buffer): Promise<void> {
    if (req.url?.split('?')[0] === '/sessions') {
      const problem = sessionProblem(req, raw, aws.authority);
      if (problem) {
        res
          .writeHead(403, { 'content-type': 'application/json', 'x-amzn-errortype': 'AccessDeniedException' })
          .end(JSON.stringify({ message: problem }));
        return;
      }
      aws.sessions.push({
        body: JSON.parse(raw.toString()) as Record<string, unknown>,
        certificate: new X509Certificate(Buffer.from(String(req.headers['x-amz-x509']), 'base64')),
      });
      const credentials = {
        accessKeyId: 'ASIAFAKEFAKEFAKEFAKE',
        secretAccessKey: 'made-up-role-secret',
        sessionToken: 'made-up-session-token',
        expiration: new Date(Date.now() + 3600_000).toISOString(),
      };
      res
        .writeHead(201, { 'content-type': 'application/json' })
        .end(JSON.stringify({ credentialSet: [{ credentials }], subjectArn: 'arn' }));
      return;
    }
    const url = new URL(req.url ?? '/', 'http://s3.local');
    const [, bucket, ...rest] = url.pathname.split('/');
    const key = decodeURIComponent(rest.join('/'));
    if (req.headers['x-amz-security-token'] !== 'made-up-session-token') return void s3Error(res, 403, 'AccessDenied');
    if (bucket !== aws.bucket) return void s3Error(res, 404, 'NoSuchBucket');
    if (req.method === 'GET' && url.searchParams.get('list-type') === '2') {
      await aws.onList?.();
      const keys = [...aws.objects.keys()].filter((k) => k.startsWith(url.searchParams.get('prefix') ?? '')).sort();
      const from = Number(url.searchParams.get('continuation-token') ?? 0);
      const more = from + 2 < keys.length;
      const contents = keys
        .slice(from, from + 2)
        .map((k) => `<Contents><Key>${k}</Key><Size>${aws.objects.get(k)?.length}</Size></Contents>`);
      return void xml(
        res,
        200,
        `<ListBucketResult><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${from + 2}</NextContinuationToken>` : ''}${contents.join('')}</ListBucketResult>`,
      );
    }
    const uploadId = url.searchParams.get('uploadId');
    if (req.method === 'PUT') {
      await aws.onPut?.(key);
      if (aws.refusePut && key.includes(aws.refusePut)) return void s3Error(res, 403, 'AccessDenied');
      const body = unchunk(req, raw);
      if (uploadId) parts.get(uploadId)?.set(Number(url.searchParams.get('partNumber')), body);
      else if (refusedObject(req, res, key)) return;
      else aws.objects.set(key, body);
      return void res.writeHead(200, { etag: `"${sha256(body)}"` }).end();
    }
    if (req.method === 'POST' && url.searchParams.has('uploads')) {
      const id = `upload-${++aws.multipartUploads}`;
      parts.set(id, new Map());
      return void xml(
        res,
        200,
        `<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
      );
    }
    if (req.method === 'POST' && uploadId) {
      if (refusedObject(req, res, key)) return;
      const sent = [...(parts.get(uploadId) ?? new Map<number, Buffer>())]
        .sort(([a], [b]) => a - b)
        .map(([, part]) => part);
      aws.objects.set(key, Buffer.concat(sent));
      return void xml(
        res,
        200,
        `<CompleteMultipartUploadResult><Key>${key}</Key><ETag>"done"</ETag></CompleteMultipartUploadResult>`,
      );
    }
    if (req.method === 'DELETE' && uploadId) aws.abortedUploads++;
    if (req.method === 'DELETE') return void res.writeHead(204).end();
    s3Error(res, 400, 'NotImplemented');
  }

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  aws.endpoints = { rolesAnywhere: origin, s3: origin };
  return aws;
}
