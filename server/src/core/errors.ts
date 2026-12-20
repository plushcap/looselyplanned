/** A refusal written for people. Anything else that is thrown is answered as a generic failure and logged. */
export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;
  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}
export const notFound = (what: string): AppError =>
  new AppError(404, 'NOT_FOUND', `That ${what} isn't here. It may have been deleted, or it isn't shared with you.`);
export const forbidden = (message = "Your role doesn't allow that."): AppError =>
  new AppError(403, 'FORBIDDEN', message);
export const invalid = (message: string, code = 'INVALID'): AppError => new AppError(400, code, message);
export const conflict = (message: string, code = 'CONFLICT'): AppError => new AppError(409, code, message);
export const unauthorized = (message = 'Sign in to continue.', code = 'SIGN_IN_REQUIRED'): AppError =>
  new AppError(401, code, message);
export const reauthRequired = (): AppError =>
  new AppError(403, 'REAUTH_REQUIRED', 'Confirm it is you, then try again.');
