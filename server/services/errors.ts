export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly detail?: unknown,
  ) { super(message); this.name = 'AppError'; }
}

export const badRequest = (message: string, detail?: unknown) => new AppError(400, 'bad_request', message, detail);
export const unauthorized = (message = 'Authentication required') => new AppError(401, 'unauthorized', message);
export const forbidden = (message = 'You do not have permission to do that') => new AppError(403, 'forbidden', message);
export const notFound = (message = 'Not found') => new AppError(404, 'not_found', message);
export const conflict = (message: string, detail?: unknown) => new AppError(409, 'conflict', message, detail);
export const unavailable = (message: string, detail?: unknown) => new AppError(503, 'unavailable', message, detail);

/**
 * True when a database write failed because of a unique index. PGlite and
 * Postgres word this differently, and the constraint name may arrive in the
 * message or in `constraint`, so both are inspected.
 */
export function isUniqueViolation(error: unknown, constraint?: string): boolean {
  const err = error as { code?: string; message?: string; detail?: string; constraint?: string } | null;
  if (!err) return false;
  const text = `${err.message ?? ''} ${err.detail ?? ''} ${err.constraint ?? ''}`;
  const unique = err.code === '23505' || /duplicate key value|unique constraint|UNIQUE constraint/i.test(text);
  if (!unique) return false;
  return constraint ? text.includes(constraint) : true;
}
