import type { z } from 'zod';
import type { Actions } from './actions/registry.ts';

/** The contract the web app imports, as types alone: none of the server's code reaches the browser. */
export type { CalendarItem } from './actions/overview.ts';
export type { Chip } from './services/links.ts';
export type ActionName = keyof Actions;
export type ActionInput<K extends ActionName> = z.input<Actions[K]['input']>;
/** As JSON carries it: a Date arrives as text. */
export type Json<T> = T extends Date
  ? string
  : T extends (infer U)[]
    ? Json<U>[]
    : T extends object
      ? { [K in keyof T]: Json<T[K]> }
      : T;
export type ActionOutput<K extends ActionName> = Json<Awaited<ReturnType<Actions[K]['run']>>>;
type S3 = typeof import('./backup/s3.ts');
/** What Settings shows of the copies in S3. */
export type S3Status = Json<Awaited<ReturnType<S3['s3Commands']['status']['run']>>>;
export type S3Files = Awaited<ReturnType<S3['s3Commands']['files']['run']>>;
