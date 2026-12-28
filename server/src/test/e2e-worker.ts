/**
 * The backup worker as the browser tests run it: with a stand-in for AWS. A test makes AWS trust a server, as running
 * its template would, by sending the template to http://127.0.0.1:8092, which answers with the stack's outputs.
 */
import { createServer } from 'node:http';
import { setS3Endpoints } from '../backup/s3.ts';
import { startFakeAws } from './fake-aws.ts';

const aws = await startFakeAws(),
  id = '11111111-2222-3333-4444-555555555555';
setS3Endpoints(aws.endpoints);
createServer((req, res) => {
  void (async () => {
    let template = '';
    for await (const chunk of req) template += String(chunk);
    aws.authority = (/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/.exec(template)?.[0] ?? '').replace(
      /^ +/gm,
      '',
    );
    res.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        BucketName: aws.bucket,
        TrustAnchorArn: `arn:aws:rolesanywhere:us-east-1:123456789012:trust-anchor/${id}`,
        ProfileArn: `arn:aws:rolesanywhere:us-east-1:123456789012:profile/${id}`,
        RoleArn: 'arn:aws:iam::123456789012:role/backups',
      }),
    );
  })();
}).listen(8092, '127.0.0.1');
await import('../worker.ts');
