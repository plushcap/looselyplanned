import { pino } from 'pino';
import { config } from './config.ts';

const SENSITIVE = [
  'password',
  'pin',
  'code',
  'token',
  'number',
  'secret',
  'fileKey',
  'authorization',
  'cookie',
  'refresh_token',
  'access_token',
  'client_secret',
  'code_verifier',
];
/** Structured JSON logs. Never log a request body, a search text or an ID number. */
export const logger = pino({
  level: config().NODE_ENV === 'test' ? 'silent' : config().LOG_LEVEL,
  redact: {
    paths: SENSITIVE.flatMap((k) => [k, `*.${k}`, `*.*.${k}`]).concat(
      'req.headers.cookie',
      'req.headers.authorization',
      'res.headers["set-cookie"]',
    ),
    censor: '[redacted]',
  },
});
