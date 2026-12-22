export class AppError extends Error {
  code: string;
  status: number;
  details?: unknown;
  constructor(code: string, message: string, opts: { status?: number; details?: unknown } = {}) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = opts.status ?? 400;
    this.details = opts.details;
  }
}

export function errorBody(err: unknown): Record<string, unknown> {
  if (err instanceof AppError) {
    return {
      error: err.code,
      message: err.message,
      ...(err.details !== undefined ? { details: err.details } : {}),
    };
  }
  return { error: 'INTERNAL_ERROR', message: 'Something went wrong.' };
}
