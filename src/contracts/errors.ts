// Typed API error contracts, envelopes, and AppError class.
// Browser- and Worker-safe (ES2022/Safari 16+, zero DOM, Node, or Cloudflare globals).

export const STANDARD_ERROR_CODES = [
  'error',
  'bad_request',
  'validation_error',
  'unauthenticated',
  'forbidden',
  'not_found',
  'method_not_allowed',
  'conflict',
  'gone',
  'too_big',
  'unsupported_media_type',
  'rate_limited',
  'busy',
  'unavailable',
  'internal',
  'confirm_required',
  'mfa_required',
  'csrf',
  'pending',
  'upgrade_required',
  'storage_full',
  'license_required',
  'license_invited_only',
  'not_owner',
  'mail_failed',
  'email_unverified',
  'network',
  'not_confirmed',
  'jam_free_only',
] as const;

export type KnownApiErrorCode = typeof STANDARD_ERROR_CODES[number];
export type ApiErrorCode = KnownApiErrorCode | (string & {});

export interface ErrorFieldIssue {
  path: string;
  message: string;
  code?: string;
}

export interface ApiErrorDetail {
  code: ApiErrorCode;
  message: string;
  requestId?: string;
  hint?: string;
  key?: string;
  params?: Record<string, string>;
  fields?: ErrorFieldIssue[];
  details?: unknown;
}

export interface ApiErrorEnvelope {
  ok: false;
  error: ApiErrorDetail;
}

export interface ApiSuccessEnvelope<T> {
  ok: true;
  data: T;
}

export interface PageMeta {
  cursor: string | null;
  nextCursor: string | null;
  hasMore: boolean;
  limit: number;
  total?: number;
  page?: number;
  per_page?: number;
  pages?: number;
}

export interface PaginatedEnvelope<T> {
  ok: true;
  data: T[];
  page: PageMeta;
}

export type ApiEnvelope<T> = ApiSuccessEnvelope<T> | ApiErrorEnvelope;

/** Thrown anywhere in a request or domain service; converted to an API JSON envelope or MCP error. */
export class AppError extends Error {
  constructor(
    public status: number,
    message: string,
    public code: ApiErrorCode = 'error',
    public hint?: string,
    public fields?: ErrorFieldIssue[],
    public details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const okEnvelope = <T>(data: T): ApiSuccessEnvelope<T> => ({ ok: true, data });

export function errEnvelope(
  detail: ApiErrorDetail,
): ApiErrorEnvelope {
  return { ok: false, error: detail };
}

export function toErrorEnvelope(
  err: unknown,
  opts: {
    requestId?: string;
    catalog?: { key: string; params: Record<string, string> } | null;
    internalMessage?: string;
  } = {},
): { status: number; body: ApiErrorEnvelope } {
  if (err instanceof AppError) {
    return {
      status: err.status,
      body: {
        ok: false,
        error: {
          code: err.code,
          message: err.message,
          ...(opts.requestId ? { requestId: opts.requestId } : {}),
          ...(err.hint ? { hint: err.hint } : {}),
          ...(opts.catalog ? { key: opts.catalog.key, params: opts.catalog.params } : {}),
          ...(err.fields?.length ? { fields: err.fields } : {}),
          ...(err.details !== undefined ? { details: err.details } : {}),
        },
      },
    };
  }
  return {
    status: 500,
    body: {
      ok: false,
      error: {
        code: 'internal',
        message: opts.internalMessage || 'Something went wrong on our side.',
        ...(opts.requestId ? { requestId: opts.requestId } : {}),
        key: 'platform.internal',
        params: {},
      },
    },
  };
}
