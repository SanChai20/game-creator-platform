// HearthCade -> GameJury REST API adapter & Webhook signature verifier.
// Pure Web-standard implementation (fetch, crypto.subtle, URL, Headers) that runs identically in
// Cloudflare Workers (`game-creator-platform-sandbox`) and Node.js E2E/unit test suites.
//
// Security invariants:
// - All credentials MUST be injected via Env / environment variables; never hardcoded.
// - Plaintext secrets (`cfAccessClientSecret`, `sandboxAdminSecret`, `apiKey`, `fk_live_*`) are
//   scrubbed from errors, telemetry, and JSON serialization.
// - Server-to-server direct calls NEVER send a browser `Origin` header.
// - `redirect: 'manual'` catches Cloudflare Access `302` redirects immediately without retry.
// - `manual_review_pending` is NEVER treated as `approved` for automatic publishing.
import type { Env } from './env';
import { hmacHex, safeEqual, sha256 } from './util';

export const DEFAULT_GAMEJURY_SANDBOX_BASE_URL = 'https://gamejury-console-sandbox.sanchai-a65.workers.dev';
export const DEFAULT_SANDBOX_MAX_UPLOAD_BYTES = 2 * 1024 * 1024; // 2,097,152 bytes (2 MiB)
export const WEBHOOK_MAX_SKEW_SECONDS = 300;
export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_RETRIES = 3;

export const ALLOWED_UPLOAD_CONTENT_TYPES = [
  'application/zip',
  'application/gzip',
  'application/zstd',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/svg+xml',
  'application/octet-stream',
] as const;

export type UploadContentType = (typeof ALLOWED_UPLOAD_CONTENT_TYPES)[number] | (string & {});
export type SandboxAiMode = 'live_cached' | 'live_fresh' | 'mock';
export type UploadMode = 'edge_proxy' | 'direct_r2_presigned';
export type EvidenceAudience = 'platform_internal' | 'creator_safe';
export type SanitizeProfile = 'game-bundle' | 'ugc-image' | 'svg-strict';

export const IN_PROGRESS_REVIEW_STATUSES = new Set([
  'submitted',
  'ingesting',
  'l0_scanning',
  'l1_smoke',
  'l2_triage',
  'l3_gpu_eval',
  'synthesizing',
]);

export const TERMINAL_REVIEW_STATUSES = new Set([
  'approved',
  'rejected_hard_gate',
  'rejected_quality_floor',
  'manual_review_pending',
  'cancelled',
  'superseded',
  'error_retryable',
]);

export const TERMINAL_SANITIZE_STATUSES = new Set([
  'completed',
  'failed_retryable',
  'shredded',
]);

export type ReviewInProgressStatus =
  | 'submitted'
  | 'ingesting'
  | 'l0_scanning'
  | 'l1_smoke'
  | 'l2_triage'
  | 'l3_gpu_eval'
  | 'synthesizing';

export type ReviewTerminalStatus =
  | 'approved'
  | 'rejected_hard_gate'
  | 'rejected_quality_floor'
  | 'manual_review_pending'
  | 'cancelled'
  | 'superseded'
  | 'error_retryable';

export type ReviewStatus = ReviewInProgressStatus | ReviewTerminalStatus | (string & {});

export type SanitizeStatus =
  | 'queued'
  | 'sanitizing'
  | 'semantic_gating'
  | 'completed'
  | 'failed_retryable'
  | 'shredded'
  | (string & {});

export type SanitizeVerdict = 'clean' | 'sanitized' | 'blocked' | 'quarantined_review' | (string & {});

export interface GameJuryErrorDetail {
  field?: string;
  code?: string;
  message?: string;
  [key: string]: unknown;
}

export interface GameJuryTelemetryEvent {
  method: string;
  url: string;
  path: string;
  status: number;
  durationMs: number;
  requestId: string | null;
  attempt: number;
  idempotencyKey?: string;
  errorCode?: string;
  retryScheduled?: boolean;
  retryDelayMs?: number;
}

export interface GameJuryClientConfig {
  baseUrl?: string;
  cfAccessClientId?: string;
  cfAccessClientSecret?: string;
  sandboxAdminSecret?: string;
  apiKey?: string;
  maxUploadBytes?: number;
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  allowInsecureLocalhost?: boolean;
  userAgent?: string;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  randomImpl?: () => number;
  onTelemetry?: (event: GameJuryTelemetryEvent) => void;
}

export interface GameJuryHealthResponse {
  ok: boolean;
  service?: string;
  upstreams?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface SeedSandboxTenantInput {
  tenant_name: string;
  contact_email?: string;
  allowed_domains: string[];
  billing_mode?: 'trial_only' | 'prepaid_credits' | 'stripe_postpaid' | (string & {});
  scopes?: string[];
  [key: string]: unknown;
}

export interface SeedSandboxTenantResponse {
  tenant_id: string;
  fk_live_key?: string;
  live_key_id?: string;
  api_key?: string;
  webhook_secret?: string;
  [key: string]: unknown;
}

export interface AddSandboxCreditsInput {
  amount_usd?: number;
  amount_cents?: number;
  credits_usd?: number;
  reason?: string;
  [key: string]: unknown;
}

export interface RequestUploadInput {
  filename: string;
  content_type: UploadContentType;
  size_bytes: number;
  sha256: string;
}

export interface RequestUploadResponse {
  upload_id: string;
  put_url: string;
  expires_at?: string;
  upload_mode: UploadMode;
  complete_url?: string;
  required_headers?: Record<string, string>;
  [key: string]: unknown;
}

export interface UploadArtifactInput {
  filename: string;
  contentType: UploadContentType;
  bytes: Uint8Array | ArrayBuffer;
  sha256?: string;
  /** Only for negative E2E testing of server-side 413 handling. */
  skipClientSizeCheck?: boolean;
  /** Only for negative E2E testing of server-side size mismatch handling. */
  declaredSizeBytes?: number;
}

export interface UploadedArtifactResult {
  upload_id: string;
  sha256: string;
  size_bytes: number;
  upload_mode: UploadMode;
  expires_at?: string;
  complete_response?: Record<string, unknown>;
  artifact: {
    kind: 'uploaded_artifact';
    upload_id: string;
    sha256: string;
  };
}

export type ReviewArtifactInput =
  | { kind: 'uploaded_artifact'; upload_id: string; sha256: string }
  | { kind: 'signed_archive_url'; url: string; sha256: string }
  | { kind: 'ephemeral_preview'; url: string; auth_headers?: Record<string, string> }
  | { kind: 'sanitized_artifact'; sanitize_id: string; sha256: string };

export interface SubmitReviewInput {
  game_id: string;
  version: string;
  title: string;
  artifact: ReviewArtifactInput;
  retention_policy?: string;
  evidence_retention_policy?: string;
  inference_boundary?: string;
  priority_tier?: string;
  auto_cancel_previous?: boolean;
  force_reeval?: boolean;
  callback_url?: string;
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface SubmitReviewOptions {
  /** Omit to auto-generate a UUID. Pass explicit `null` ONLY to test server-side 400 ERR_MISSING_IDEMPOTENCY_KEY. */
  idempotencyKey?: string | null;
  aiMode?: SandboxAiMode;
  enableL3?: boolean;
  l3PlaySeconds?: number;
  extraHeaders?: Record<string, string>;
}

export interface SubmitReviewResponse {
  review_id: string;
  status: ReviewStatus;
  cache_hit?: boolean;
  superseded_review_ids?: string[];
  status_url?: string;
  events_url?: string;
  estimated_seconds?: number;
  [key: string]: unknown;
}

export interface RubricScoreEntry {
  dimension?: string;
  raw_score?: number;
  weight?: number;
  floor_passed?: boolean;
  evidence_refs?: string[];
  [key: string]: unknown;
}

export interface EvidenceArtifactMeta {
  evidence_id?: string;
  id?: string;
  kind?: string;
  audience?: string;
  signed_url?: string; // MUST NOT be present on GET /v1/reviews/{id}; flagged if leaked
  url?: string;
  blob_url?: string;
  [key: string]: unknown;
}

export interface ReviewReport {
  review_id: string;
  game_id?: string;
  version?: string;
  status: ReviewStatus;
  verdict?: ReviewTerminalStatus | string;
  terminal_stage?: string;
  overall_score?: number | null;
  hard_gates?: Array<Record<string, unknown>>;
  rubric_scores?: RubricScoreEntry[];
  l3_telemetry?: Record<string, unknown> | null;
  remediation_hints?: Array<Record<string, unknown>>;
  evidence_artifacts?: EvidenceArtifactMeta[];
  escalation_reasons?: string[];
  signature?: unknown;
  [key: string]: unknown;
}

export interface ListReviewsQuery {
  game_id?: string;
  status?: string;
  limit?: number;
  cursor?: string;
}

export interface AppealReviewInput {
  supplementary_upload_id: string;
  reason: string;
  notes?: string;
}

export type SanitizeInputRef =
  | { kind: 'uploaded_artifact'; upload_id: string; sha256: string }
  | { kind: 'signed_archive_url'; url: string; sha256: string };

export interface SubmitSanitizeInput {
  profile: SanitizeProfile;
  input: SanitizeInputRef;
  retention_policy?: string;
  wait_ms?: number;
  callback_url?: string;
  options?: Record<string, unknown>;
  external_ref?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface SubmitSanitizeOptions {
  /** Omit to auto-generate a UUID. Pass explicit `null` ONLY to test server-side 400 ERR_MISSING_IDEMPOTENCY_KEY. */
  idempotencyKey?: string | null;
  extraHeaders?: Record<string, string>;
}

export interface SanitizeReport {
  sanitize_id: string;
  status: SanitizeStatus;
  verdict?: SanitizeVerdict;
  profile?: SanitizeProfile;
  security_report?: Record<string, unknown>;
  ai_decision?: Record<string, unknown>;
  recommended_hosting_headers?: {
    static_asset_headers?: Record<string, string>;
    game_document_headers?: Record<string, string>;
    [key: string]: unknown;
  };
  output?: {
    download_url?: string;
    sha256?: string;
    size_bytes?: number;
    review_handoff?: {
      artifact?: { kind: 'sanitized_artifact'; sanitize_id: string; sha256: string };
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface BlobDownloadResult {
  status: number;
  bytes: Uint8Array;
  contentType: string | null;
  cacheControl: string | null;
  csp: string | null;
  requestId: string | null;
  headers: Record<string, string>;
}

export interface WaitOptions<T> {
  pollIntervalMs?: number;
  timeoutMs?: number;
  onPoll?: (state: T, pollCount: number) => void;
}

export interface HearthCadePublishDecision {
  action: 'auto_approve' | 'manual_review_required' | 'reject' | 'retry_later' | 'aborted' | 'hold_unknown';
  canPublish: boolean;
  effectiveOutcome: string;
  reason: string;
}

export interface GameJuryWebhookEnvelope {
  event_id: string;
  event_type: string;
  occurred_at?: string;
  tenant_id?: string;
  data?: {
    review_id?: string;
    sanitize_id?: string;
    verdict?: string;
    overall_score?: number | null;
    report_url?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface VerifyGameJuryWebhookResult {
  ok: boolean;
  reason?: string;
  timestampSec?: number;
  deliveryId?: string | null;
  eventId?: string | null;
  envelope?: GameJuryWebhookEnvelope;
}

const DEFAULT_SLEEP = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503]);

/** Scrubs known secrets and GameJury key tokens from diagnostic strings so secrets never enter logs or errors. */
export function redactGameJurySecrets(text: string, secrets: Array<string | undefined | null> = []): string {
  let out = String(text || '');
  for (const s of secrets) {
    const trimmed = String(s || '').trim();
    if (trimmed.length >= 6) {
      out = out.split(trimmed).join('[REDACTED]');
    }
  }
  out = out.replace(/\bfk_(?:live|test)_[A-Za-z0-9_-]{8,}\b/g, 'fk_[REDACTED]');
  return out;
}

function sanitizeRedirectLocation(location: string | null): string | null {
  if (!location) return null;
  try {
    const u = new URL(location);
    return `${u.origin}${u.pathname}`;
  } catch {
    return location.split('?')[0] || null;
  }
}

export function parseRetryAfterMs(headerVal: string | null, nowMs = Date.now()): number | null {
  if (!headerVal) return null;
  const trimmed = headerVal.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    if (Number.isFinite(secs) && secs >= 0) return Math.min(60_000, Math.round(secs * 1000));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(60_000, Math.max(0, dateMs - nowMs));
  }
  return null;
}

export class GameJuryError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: GameJuryErrorDetail[];
  readonly requestId: string | null;
  readonly retryable: boolean;
  readonly retryAfterMs: number | null;
  readonly location: string | null;
  readonly balanceInfo: Record<string, unknown> | null;
  readonly rawBodySnippet: string | null;

  constructor(params: {
    status: number;
    code: string;
    message: string;
    details?: GameJuryErrorDetail[];
    requestId?: string | null;
    retryable?: boolean;
    retryAfterMs?: number | null;
    location?: string | null;
    balanceInfo?: Record<string, unknown> | null;
    rawBodySnippet?: string | null;
    cause?: unknown;
  }) {
    super(params.message, params.cause !== undefined ? { cause: params.cause } : undefined);
    this.name = 'GameJuryError';
    this.status = params.status;
    this.code = params.code;
    this.details = Array.isArray(params.details) ? params.details : [];
    this.requestId = params.requestId ?? null;
    this.retryable = Boolean(params.retryable);
    this.retryAfterMs = params.retryAfterMs ?? null;
    this.location = params.location ?? null;
    this.balanceInfo = params.balanceInfo ?? null;
    this.rawBodySnippet = params.rawBodySnippet ?? null;
  }

  isCfAccessRedirect(): boolean {
    return this.status === 302 || this.code === 'ERR_CF_ACCESS_REDIRECT';
  }

  isAuthError(): boolean {
    return this.status === 401;
  }

  isInsufficientCredits(): boolean {
    return this.status === 402 || this.code === 'ERR_INSUFFICIENT_CREDITS';
  }

  isExpiredResource(): boolean {
    return this.status === 410;
  }

  isTooLarge(): boolean {
    return this.status === 413;
  }

  isConflictOrNotFound(): boolean {
    return this.status === 404 || this.status === 409;
  }

  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      status: this.status,
      code: this.code,
      message: this.message,
      requestId: this.requestId,
      retryable: this.retryable,
      retryAfterMs: this.retryAfterMs,
      details: this.details,
      ...(this.location ? { location: this.location } : {}),
      ...(this.balanceInfo ? { balanceInfo: this.balanceInfo } : {}),
    };
  }
}

/**
 * Deterministic HearthCade publish policy mapper for a GameJury ReviewReport.
 * Hard platform safety rule: `manual_review_pending` is NEVER treated as `approved` and NEVER auto-publishes.
 */
export function evaluateHearthCadePublishDecision(report: Pick<ReviewReport, 'status' | 'verdict' | 'escalation_reasons'>): HearthCadePublishDecision {
  const effective = String(report.verdict || report.status || '').trim().toLowerCase();
  if (effective === 'approved' && String(report.status || '').trim().toLowerCase() !== 'manual_review_pending') {
    return {
      action: 'auto_approve',
      canPublish: true,
      effectiveOutcome: 'approved',
      reason: 'Review approved by automated GameJury funnel.',
    };
  }
  if (effective === 'manual_review_pending' || String(report.status || '').trim().toLowerCase() === 'manual_review_pending') {
    const reasons = Array.isArray(report.escalation_reasons) && report.escalation_reasons.length
      ? ` (${report.escalation_reasons.join(', ')})`
      : '';
    return {
      action: 'manual_review_required',
      canPublish: false,
      effectiveOutcome: 'manual_review_pending',
      reason: `Held for HearthCade human review; auto-publish is forbidden${reasons}.`,
    };
  }
  if (effective === 'rejected_hard_gate' || effective === 'rejected_quality_floor') {
    return {
      action: 'reject',
      canPublish: false,
      effectiveOutcome: effective,
      reason: `Review rejected (${effective}).`,
    };
  }
  if (effective === 'error_retryable') {
    return {
      action: 'retry_later',
      canPublish: false,
      effectiveOutcome: 'error_retryable',
      reason: 'Transient upstream evaluation failure; retry or escalate before publishing.',
    };
  }
  if (effective === 'cancelled' || effective === 'superseded') {
    return {
      action: 'aborted',
      canPublish: false,
      effectiveOutcome: effective,
      reason: `Review did not complete (${effective}).`,
    };
  }
  return {
    action: 'hold_unknown',
    canPublish: false,
    effectiveOutcome: effective || 'unknown',
    reason: `Fail-closed hold for non-terminal or unrecognized review state "${effective || 'unknown'}".`,
  };
}

/**
 * Verifies an incoming GameJury webhook request using `X-Funnel-Timestamp`, `X-Funnel-Delivery-Id`,
 * and `X-Funnel-Signature: v1=<hex>`:
 *   HMAC-SHA256(webhookSecret, `${X-Funnel-Timestamp}.${X-Funnel-Delivery-Id}.${rawBodyUtf8}`)
 * Enforces constant-time comparison and rejects timestamps skewed more than 300s from `nowSec`.
 */
export async function verifyGameJuryWebhookSignature(params: {
  rawBody: string;
  headers: Headers | Record<string, string | undefined>;
  webhookSecret: string;
  nowSec?: number;
  maxSkewSec?: number;
}): Promise<VerifyGameJuryWebhookResult> {
  const secret = String(params.webhookSecret || '');
  if (!secret) return { ok: false, reason: 'webhook_secret_unconfigured' };

  const getHeader = (name: string): string | null => {
    if (params.headers instanceof Headers) return params.headers.get(name);
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(params.headers || {})) {
      if (k.toLowerCase() === lower && v !== undefined) return String(v);
    }
    return null;
  };

  const tsRaw = (getHeader('x-funnel-timestamp') || '').trim();
  const sigRaw = (getHeader('x-funnel-signature') || '').trim();
  const deliveryId = (getHeader('x-funnel-delivery-id') || '').trim() || null;
  const eventId = (getHeader('x-funnel-event-id') || '').trim() || null;

  if (!tsRaw || !/^\d{1,12}$/.test(tsRaw)) {
    return { ok: false, reason: 'missing_or_invalid_timestamp', deliveryId, eventId };
  }
  const tsSec = Number(tsRaw);
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  const maxSkewSec = params.maxSkewSec ?? WEBHOOK_MAX_SKEW_SECONDS;
  if (!Number.isFinite(tsSec) || Math.abs(nowSec - tsSec) > maxSkewSec) {
    return { ok: false, reason: 'timestamp_out_of_window', timestampSec: tsSec, deliveryId, eventId };
  }

  if (!deliveryId) {
    return { ok: false, reason: 'missing_delivery_id', timestampSec: tsSec, deliveryId, eventId };
  }

  if (!sigRaw) {
    return { ok: false, reason: 'missing_signature', timestampSec: tsSec, deliveryId, eventId };
  }

  // Support single `v1=<hex>` or comma-separated rotation entries `v1=<hex1>,v1=<hex2>`
  const candidates = sigRaw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => /^v1=[0-9a-fA-F]{64}$/.test(part))
    .map((part) => part.slice(3).toLowerCase());

  if (!candidates.length) {
    return { ok: false, reason: 'malformed_signature', timestampSec: tsSec, deliveryId, eventId };
  }

  const expected = (await hmacHex(secret, `${tsRaw}.${deliveryId}.${params.rawBody}`)).toLowerCase();
  let matched = false;
  for (const cand of candidates) {
    if (safeEqual(expected, cand)) matched = true;
  }
  if (!matched) {
    return { ok: false, reason: 'signature_mismatch', timestampSec: tsSec, deliveryId, eventId };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(params.rawBody);
  } catch {
    return { ok: false, reason: 'invalid_json', timestampSec: tsSec, deliveryId, eventId };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'invalid_envelope', timestampSec: tsSec, deliveryId, eventId };
  }
  const envelope = parsed as GameJuryWebhookEnvelope;
  if (typeof envelope.event_id !== 'string' || !envelope.event_id || typeof envelope.event_type !== 'string' || !envelope.event_type) {
    return { ok: false, reason: 'missing_envelope_fields', timestampSec: tsSec, deliveryId, eventId };
  }

  return {
    ok: true,
    timestampSec: tsSec,
    deliveryId,
    eventId: eventId || envelope.event_id,
    envelope,
  };
}

/** Parses SSE (`text/event-stream`) frames into JSON event objects when `/events` responds in SSE mode. */
function parseSseEvents(text: string): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  const blocks = text.replace(/\r\n/g, '\n').split('\n\n');
  for (const block of blocks) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    let id: string | undefined;
    let eventName: string | undefined;
    const dataLines: string[] = [];
    for (const line of trimmed.split('\n')) {
      if (line.startsWith(':')) continue;
      const idx = line.indexOf(':');
      const field = idx >= 0 ? line.slice(0, idx).trim() : line.trim();
      const val = idx >= 0 ? line.slice(idx + 1).replace(/^ /, '') : '';
      if (field === 'id') id = val;
      else if (field === 'event') eventName = val;
      else if (field === 'data') dataLines.push(val);
    }
    if (!dataLines.length) continue;
    const rawData = dataLines.join('\n');
    try {
      const parsed = JSON.parse(rawData);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        events.push({ ...(id ? { id } : {}), ...(eventName ? { event: eventName } : {}), ...(parsed as Record<string, unknown>) });
      } else {
        events.push({ ...(id ? { id } : {}), ...(eventName ? { event: eventName } : {}), data: parsed });
      }
    } catch {
      events.push({ ...(id ? { id } : {}), ...(eventName ? { event: eventName } : {}), raw: rawData });
    }
  }
  return events;
}

export class GameJuryClient {
  readonly baseUrl: string;
  readonly baseOrigin: string;
  readonly maxUploadBytes: number;
  private readonly cfAccessClientId?: string;
  private readonly cfAccessClientSecret?: string;
  private readonly sandboxAdminSecret?: string;
  private apiKey?: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly userAgent: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly randomImpl: () => number;
  private readonly onTelemetry?: (event: GameJuryTelemetryEvent) => void;

  constructor(config: GameJuryClientConfig = {}) {
    const rawBase = String(config.baseUrl || DEFAULT_GAMEJURY_SANDBOX_BASE_URL).trim().replace(/\/+$/, '');
    let parsed: URL;
    try {
      parsed = new URL(rawBase);
    } catch {
      throw new Error(`Invalid GameJury baseUrl: "${rawBase}"`);
    }
    const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1';
    if (parsed.protocol !== 'https:' && !(config.allowInsecureLocalhost && isLocal && parsed.protocol === 'http:')) {
      throw new Error(`GameJury baseUrl must use https: (got "${parsed.protocol}")`);
    }

    this.baseUrl = `${parsed.origin}${parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '')}`;
    this.baseOrigin = parsed.origin;
    this.cfAccessClientId = config.cfAccessClientId?.trim() || undefined;
    this.cfAccessClientSecret = config.cfAccessClientSecret?.trim() || undefined;
    this.sandboxAdminSecret = config.sandboxAdminSecret?.trim() || undefined;
    this.apiKey = config.apiKey?.trim() || undefined;
    this.maxUploadBytes = Number.isFinite(config.maxUploadBytes) && (config.maxUploadBytes as number) > 0
      ? Math.floor(config.maxUploadBytes as number)
      : DEFAULT_SANDBOX_MAX_UPLOAD_BYTES;
    this.timeoutMs = Number.isFinite(config.timeoutMs) && (config.timeoutMs as number) >= 500
      ? Math.floor(config.timeoutMs as number)
      : DEFAULT_TIMEOUT_MS;
    this.maxRetries = Number.isFinite(config.maxRetries) && (config.maxRetries as number) >= 0
      ? Math.min(5, Math.floor(config.maxRetries as number))
      : DEFAULT_MAX_RETRIES;
    this.retryBaseDelayMs = Number.isFinite(config.retryBaseDelayMs) && (config.retryBaseDelayMs as number) >= 1
      ? Math.floor(config.retryBaseDelayMs as number)
      : 400;
    this.userAgent = config.userAgent?.trim() || 'hearthcade-gamejury-client/1.0';
    this.fetchImpl = config.fetchImpl || globalThis.fetch.bind(globalThis);
    this.sleepImpl = config.sleepImpl || DEFAULT_SLEEP;
    this.randomImpl = config.randomImpl || Math.random;
    this.onTelemetry = config.onTelemetry;
  }

  /** Updates the tenant Bearer API key (e.g., immediately after `seedSandboxTenant`). */
  setApiKey(apiKey: string): void {
    const trimmed = String(apiKey || '').trim();
    if (!trimmed) throw new Error('GameJury apiKey must be a non-empty string.');
    this.apiKey = trimmed;
  }

  hasApiKey(): boolean {
    return Boolean(this.apiKey);
  }

  /** Safe JSON representation — NEVER exposes credentials. */
  toJSON(): Record<string, unknown> {
    return {
      baseUrl: this.baseUrl,
      hasCfAccess: Boolean(this.cfAccessClientId && this.cfAccessClientSecret),
      hasSandboxAdmin: Boolean(this.sandboxAdminSecret),
      hasApiKey: Boolean(this.apiKey),
      maxUploadBytes: this.maxUploadBytes,
      timeoutMs: this.timeoutMs,
      maxRetries: this.maxRetries,
    };
  }

  private getSecretsList(): Array<string | undefined> {
    return [this.cfAccessClientSecret, this.sandboxAdminSecret, this.apiKey];
  }

  private scrub(text: string): string {
    return redactGameJurySecrets(text, this.getSecretsList());
  }

  private resolveServiceUrl(pathOrUrl: string): string {
    if (/^https?:\/\//i.test(pathOrUrl)) return pathOrUrl;
    const norm = pathOrUrl.startsWith('/') ? pathOrUrl : `/${pathOrUrl}`;
    return `${this.baseUrl}${norm}`;
  }

  private buildHeaders(opts: {
    authMode: 'sandbox_admin_only' | 'tenant' | 'optional_tenant' | 'none';
    contentType?: string;
    accept?: string;
    idempotencyKey?: string;
    extraHeaders?: Record<string, string>;
    omitDefaultUserAgent?: boolean;
  }): Headers {
    const h = new Headers();
    if (!opts.omitDefaultUserAgent) {
      h.set('user-agent', this.userAgent);
    }
    if (opts.accept) h.set('accept', opts.accept);
    if (opts.contentType) h.set('content-type', opts.contentType);

    if (opts.authMode !== 'none') {
      if (this.cfAccessClientId && this.cfAccessClientSecret) {
        h.set('cf-access-client-id', this.cfAccessClientId);
        h.set('cf-access-client-secret', this.cfAccessClientSecret);
      }
      if (this.sandboxAdminSecret) {
        h.set('x-gamejury-sandbox-admin', this.sandboxAdminSecret);
      }
      if (opts.authMode === 'tenant') {
        if (!this.apiKey) {
          throw new GameJuryError({
            status: 401,
            code: 'ERR_MISSING_API_KEY',
            message: 'GAMEJURY_API_KEY is not configured on GameJuryClient.',
            retryable: false,
          });
        }
        h.set('authorization', `Bearer ${this.apiKey}`);
      } else if (opts.authMode === 'optional_tenant' && this.apiKey) {
        h.set('authorization', `Bearer ${this.apiKey}`);
      }
    }

    if (opts.idempotencyKey) {
      h.set('idempotency-key', opts.idempotencyKey);
    }

    if (opts.extraHeaders) {
      for (const [k, v] of Object.entries(opts.extraHeaders)) {
        const lower = k.toLowerCase();
        // Server-to-server adapter: never forward browser Origin headers to GameJury
        if (lower === 'origin') continue;
        // Strict direct R2 presigned PUT guard: never forward auth/access headers
        if (
          opts.authMode === 'none'
          && (lower === 'authorization'
            || lower === 'cf-access-client-id'
            || lower === 'cf-access-client-secret'
            || lower === 'x-gamejury-sandbox-admin')
        ) {
          continue;
        }
        if (v !== undefined && v !== null) h.set(k, String(v));
      }
    }

    return h;
  }

  private computeBackoffMs(attempt: number, retryAfterMs: number | null): number {
    if (retryAfterMs !== null && retryAfterMs >= 0) return retryAfterMs;
    const exp = this.retryBaseDelayMs * Math.pow(2, attempt);
    const jitter = Math.round(this.randomImpl() * Math.min(250, exp * 0.35));
    return Math.min(15_000, exp + jitter);
  }

  private async requestRaw(params: {
    method: string;
    pathOrUrl: string;
    authMode: 'sandbox_admin_only' | 'tenant' | 'optional_tenant' | 'none';
    body?: string | Uint8Array | null;
    contentType?: string;
    accept?: string;
    idempotencyKey?: string;
    extraHeaders?: Record<string, string>;
    omitDefaultUserAgent?: boolean;
    timeoutMs?: number;
    allowRetry?: boolean;
  }): Promise<{ res: Response; requestId: string | null; durationMs: number; attempt: number }> {
    const url = this.resolveServiceUrl(params.pathOrUrl);
    const parsedUrl = new URL(url);
    const path = `${parsedUrl.pathname}${parsedUrl.search}`;
    const timeoutMs = params.timeoutMs ?? this.timeoutMs;
    const maxAttempts = params.allowRetry === false ? 1 : 1 + this.maxRetries;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const headers = this.buildHeaders({
        authMode: params.authMode,
        contentType: params.contentType,
        accept: params.accept,
        idempotencyKey: params.idempotencyKey,
        extraHeaders: params.extraHeaders,
        omitDefaultUserAgent: params.omitDefaultUserAgent,
      });

      const startedAt = Date.now();
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          method: params.method,
          headers,
          body: params.body === undefined || params.body === null ? undefined : (params.body as BodyInit),
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        const durationMs = Date.now() - startedAt;
        const isLast = attempt >= maxAttempts - 1;
        const retryDelayMs = isLast ? undefined : this.computeBackoffMs(attempt, null);
        this.onTelemetry?.({
          method: params.method,
          url,
          path,
          status: 0,
          durationMs,
          requestId: null,
          attempt: attempt + 1,
          ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
          errorCode: 'ERR_NETWORK_OR_TIMEOUT',
          retryScheduled: !isLast,
          ...(retryDelayMs !== undefined ? { retryDelayMs } : {}),
        });
        if (!isLast && retryDelayMs !== undefined) {
          await this.sleepImpl(retryDelayMs);
          continue;
        }
        throw new GameJuryError({
          status: 0,
          code: 'ERR_NETWORK_OR_TIMEOUT',
          message: this.scrub(`GameJury request ${params.method} ${path} failed due to network error or timeout: ${String((err as Error)?.message || err)}`),
          retryable: true,
          cause: err,
        });
      }

      const durationMs = Date.now() - startedAt;
      const headerReqId = res.headers.get('x-request-id') || res.headers.get('cf-ray') || null;

      // 302 Cloudflare Access redirect — fail fast, never follow, never retry
      if (res.status === 302 || (res.status >= 300 && res.status < 400 && res.headers.get('location'))) {
        const loc = sanitizeRedirectLocation(res.headers.get('location'));
        const isCfAccess = Boolean(loc && /cloudflareaccess\.com/i.test(loc));
        const code = isCfAccess ? 'ERR_CF_ACCESS_REDIRECT' : 'ERR_UNEXPECTED_REDIRECT';
        await res.body?.cancel().catch(() => {});
        this.onTelemetry?.({
          method: params.method,
          url,
          path,
          status: res.status,
          durationMs,
          requestId: headerReqId,
          attempt: attempt + 1,
          ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
          errorCode: code,
          retryScheduled: false,
        });
        throw new GameJuryError({
          status: res.status,
          code,
          message: isCfAccess
            ? `Blocked by Cloudflare Access login redirect (${res.status}) at ${path}; verify CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET.`
            : `Unexpected HTTP redirect (${res.status}) at ${path}.`,
          requestId: headerReqId,
          retryable: false,
          location: loc,
        });
      }

      if (res.ok) {
        this.onTelemetry?.({
          method: params.method,
          url,
          path,
          status: res.status,
          durationMs,
          requestId: headerReqId,
          attempt: attempt + 1,
          ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
        });
        return { res, requestId: headerReqId, durationMs, attempt: attempt + 1 };
      }

      // Non-2xx error parsing
      const rawText = await res.text().catch(() => '');
      let parsedErr: Record<string, unknown> | null = null;
      if (rawText) {
        try {
          const j = JSON.parse(rawText);
          if (j && typeof j === 'object' && !Array.isArray(j)) parsedErr = j as Record<string, unknown>;
        } catch { /* non-JSON body */ }
      }

      const envelopeReqId = typeof parsedErr?.request_id === 'string' ? parsedErr.request_id : null;
      const requestId = envelopeReqId || headerReqId;
      const code = typeof parsedErr?.code === 'string' && parsedErr.code
        ? parsedErr.code
        : `ERR_HTTP_${res.status}`;
      const message = this.scrub(
        typeof parsedErr?.message === 'string' && parsedErr.message
          ? parsedErr.message
          : typeof parsedErr?.error === 'string' && parsedErr.error
            ? parsedErr.error
            : `GameJury API error ${res.status} on ${params.method} ${path}`,
      );
      const details = Array.isArray(parsedErr?.details)
        ? (parsedErr.details as GameJuryErrorDetail[])
        : [];
      const retryAfterMs = res.status === 429 ? parseRetryAfterMs(res.headers.get('retry-after')) : null;
      const isRetryable = RETRYABLE_HTTP_STATUSES.has(res.status);
      const willRetry = isRetryable && attempt < maxAttempts - 1;
      const retryDelayMs = willRetry ? this.computeBackoffMs(attempt, retryAfterMs) : undefined;

      // Capture credit balance fields on 402 without leaking secrets
      let balanceInfo: Record<string, unknown> | null = null;
      if (res.status === 402 && parsedErr) {
        balanceInfo = {};
        for (const k of ['balance_usd', 'balance_cents', 'required_usd', 'required_cents', 'shortfall_usd', 'currency', 'billing_mode']) {
          if (k in parsedErr) balanceInfo[k] = parsedErr[k];
        }
        if (!Object.keys(balanceInfo).length) balanceInfo = null;
      }

      this.onTelemetry?.({
        method: params.method,
        url,
        path,
        status: res.status,
        durationMs,
        requestId,
        attempt: attempt + 1,
        ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
        errorCode: code,
        retryScheduled: willRetry,
        ...(retryDelayMs !== undefined ? { retryDelayMs } : {}),
      });

      if (willRetry && retryDelayMs !== undefined) {
        await this.sleepImpl(retryDelayMs);
        continue;
      }

      throw new GameJuryError({
        status: res.status,
        code,
        message,
        details,
        requestId,
        retryable: isRetryable,
        retryAfterMs,
        balanceInfo,
        rawBodySnippet: rawText ? this.scrub(rawText).slice(0, 600) : null,
      });
    }

    throw new GameJuryError({
      status: 0,
      code: 'ERR_RETRY_EXHAUSTED',
      message: `GameJury request ${params.method} ${path} exhausted retries.`,
      retryable: true,
    });
  }

  private async requestJson<T>(params: {
    method: string;
    pathOrUrl: string;
    authMode: 'sandbox_admin_only' | 'tenant' | 'optional_tenant' | 'none';
    jsonBody?: unknown;
    idempotencyKey?: string;
    extraHeaders?: Record<string, string>;
    timeoutMs?: number;
    allowRetry?: boolean;
  }): Promise<{ status: number; data: T; requestId: string | null; durationMs: number; headers: Headers }> {
    const body = params.jsonBody !== undefined ? JSON.stringify(params.jsonBody) : undefined;
    const { res, requestId, durationMs } = await this.requestRaw({
      method: params.method,
      pathOrUrl: params.pathOrUrl,
      authMode: params.authMode,
      body,
      contentType: body !== undefined ? 'application/json' : undefined,
      accept: 'application/json',
      idempotencyKey: params.idempotencyKey,
      extraHeaders: params.extraHeaders,
      timeoutMs: params.timeoutMs,
      allowRetry: params.allowRetry,
    });
    const text = await res.text();
    let data: T;
    if (!text.trim()) {
      data = {} as T;
    } else {
      try {
        data = JSON.parse(text) as T;
      } catch (err) {
        throw new GameJuryError({
          status: res.status,
          code: 'ERR_INVALID_UPSTREAM_JSON',
          message: `GameJury returned non-JSON body on ${params.method} ${params.pathOrUrl} (HTTP ${res.status}).`,
          requestId,
          retryable: false,
          rawBodySnippet: this.scrub(text).slice(0, 600),
          cause: err,
        });
      }
    }
    return { status: res.status, data, requestId, durationMs, headers: res.headers };
  }

  // ---- Step 1: Health, Capabilities & Sandbox Tenant Provisioning ----

  async health(): Promise<GameJuryHealthResponse> {
    const { data } = await this.requestJson<GameJuryHealthResponse>({
      method: 'GET',
      pathOrUrl: '/api/v1/health',
      authMode: 'sandbox_admin_only',
    });
    return data;
  }

  async capabilities(): Promise<Record<string, unknown>> {
    const { data } = await this.requestJson<Record<string, unknown>>({
      method: 'GET',
      pathOrUrl: '/v1/capabilities',
      authMode: 'optional_tenant',
    });
    return data;
  }

  async seedSandboxTenant(input: SeedSandboxTenantInput): Promise<SeedSandboxTenantResponse> {
    const { data } = await this.requestJson<SeedSandboxTenantResponse>({
      method: 'POST',
      pathOrUrl: '/v1/internal/sandbox/agent/tenants/seed',
      authMode: 'sandbox_admin_only',
      jsonBody: input,
      allowRetry: false,
    });
    return data;
  }

  async addSandboxTenantCredits(tenantId: string, input: AddSandboxCreditsInput): Promise<Record<string, unknown>> {
    const { data } = await this.requestJson<Record<string, unknown>>({
      method: 'POST',
      pathOrUrl: `/v1/internal/sandbox/agent/tenants/${encodeURIComponent(tenantId)}/credits`,
      authMode: 'sandbox_admin_only',
      jsonBody: input,
      allowRetry: false,
    });
    return data;
  }

  async listSandboxWebhooks(tenantId: string): Promise<Record<string, unknown>> {
    const { data } = await this.requestJson<Record<string, unknown>>({
      method: 'GET',
      pathOrUrl: `/v1/internal/sandbox/agent/webhooks?tenant_id=${encodeURIComponent(tenantId)}`,
      authMode: 'sandbox_admin_only',
    });
    return data;
  }

  async getSandboxCostMeter(): Promise<Record<string, unknown>> {
    const { data } = await this.requestJson<Record<string, unknown>>({
      method: 'GET',
      pathOrUrl: '/v1/internal/sandbox/agent/cost-meter',
      authMode: 'sandbox_admin_only',
    });
    return data;
  }

  async cleanupSandboxTenant(tenantId: string, body?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { data } = await this.requestJson<Record<string, unknown>>({
      method: 'DELETE',
      pathOrUrl: `/v1/internal/sandbox/cleanup/${encodeURIComponent(tenantId)}`,
      authMode: 'sandbox_admin_only',
      ...(body ? { jsonBody: body } : {}),
      allowRetry: false,
    });
    return data;
  }

  // ---- Chain A: Uploads -> Reviews -> Feedback / Evidence -> Lifecycle ----

  async requestUpload(input: RequestUploadInput): Promise<RequestUploadResponse> {
    const { data } = await this.requestJson<RequestUploadResponse>({
      method: 'POST',
      pathOrUrl: '/v1/uploads',
      authMode: 'tenant',
      jsonBody: input,
    });
    return data;
  }

  async uploadBlobEdgeProxy(putUrl: string, bytes: Uint8Array, extraHeaders?: Record<string, string>): Promise<Record<string, unknown>> {
    const { res } = await this.requestRaw({
      method: 'PUT',
      pathOrUrl: putUrl,
      authMode: 'tenant',
      body: bytes,
      contentType: 'application/octet-stream',
      accept: 'application/json',
      extraHeaders,
    });
    const text = await res.text().catch(() => '');
    if (!text.trim()) return { ok: true, status: res.status };
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      return { ok: true, status: res.status, raw: text.slice(0, 200) };
    }
  }

  async uploadBlobDirectPresigned(
    putUrl: string,
    bytes: Uint8Array,
    requiredHeaders: Record<string, string> = {},
  ): Promise<{ status: number; etag: string | null }> {
    // Strictly authMode: 'none' and omitDefaultUserAgent: true so ONLY `requiredHeaders`
    // (content-length, x-amz-content-sha256) are sent to R2 — never Bearer, Access, or Admin headers.
    const { res } = await this.requestRaw({
      method: 'PUT',
      pathOrUrl: putUrl,
      authMode: 'none',
      body: bytes,
      extraHeaders: requiredHeaders,
      omitDefaultUserAgent: true,
    });
    await res.body?.cancel().catch(() => {});
    return { status: res.status, etag: res.headers.get('etag') };
  }

  async completeUpload(uploadIdOrUrl: string): Promise<Record<string, unknown>> {
    const pathOrUrl = /^https?:\/\//i.test(uploadIdOrUrl) || uploadIdOrUrl.startsWith('/')
      ? uploadIdOrUrl
      : `/v1/uploads/${encodeURIComponent(uploadIdOrUrl)}/complete`;
    const { data } = await this.requestJson<Record<string, unknown>>({
      method: 'POST',
      pathOrUrl,
      authMode: 'tenant',
      jsonBody: {},
    });
    return data;
  }

  /**
   * End-to-end artifact upload helper:
   * 1. Enforces client-side `maxUploadBytes` preflight (unless `skipClientSizeCheck: true` for negative tests).
   * 2. Computes lowercase 64-hex SHA-256 via `crypto.subtle` if not supplied.
   * 3. Requests upload authorization via `POST /v1/uploads`.
   * 4. Uploads binary payload via either `edge_proxy` or `direct_r2_presigned` + `/complete`.
   */
  async uploadArtifact(input: UploadArtifactInput): Promise<UploadedArtifactResult> {
    const bytes = input.bytes instanceof Uint8Array ? input.bytes : new Uint8Array(input.bytes);
    const declaredSize = input.declaredSizeBytes ?? bytes.byteLength;

    if (!input.skipClientSizeCheck && declaredSize > this.maxUploadBytes) {
      throw new GameJuryError({
        status: 413,
        code: 'ERR_PAYLOAD_TOO_LARGE',
        message: `Artifact "${input.filename}" (${declaredSize} bytes) exceeds maxUploadBytes (${this.maxUploadBytes} bytes).`,
        retryable: false,
      });
    }

    const digest = (input.sha256 || (await sha256(bytes))).toLowerCase();
    const auth = await this.requestUpload({
      filename: input.filename,
      content_type: input.contentType,
      size_bytes: declaredSize,
      sha256: digest,
    });

    let completeRes: Record<string, unknown> | undefined;
    if (auth.upload_mode === 'direct_r2_presigned') {
      await this.uploadBlobDirectPresigned(auth.put_url, bytes, auth.required_headers || {});
      completeRes = await this.completeUpload(auth.complete_url || auth.upload_id);
    } else {
      completeRes = await this.uploadBlobEdgeProxy(auth.put_url, bytes);
    }

    return {
      upload_id: auth.upload_id,
      sha256: digest,
      size_bytes: bytes.byteLength,
      upload_mode: auth.upload_mode,
      expires_at: auth.expires_at,
      complete_response: completeRes,
      artifact: {
        kind: 'uploaded_artifact',
        upload_id: auth.upload_id,
        sha256: digest,
      },
    };
  }

  async submitReview(payload: SubmitReviewInput, opts: SubmitReviewOptions = {}): Promise<SubmitReviewResponse> {
    const idempotencyKey = opts.idempotencyKey === null
      ? undefined
      : (opts.idempotencyKey || crypto.randomUUID());

    const extraHeaders: Record<string, string> = { ...(opts.extraHeaders || {}) };
    if (opts.aiMode) extraHeaders['x-sandbox-ai-mode'] = opts.aiMode;
    if (opts.enableL3 === true) extraHeaders['x-sandbox-enable-l3'] = 'true';
    if (opts.l3PlaySeconds !== undefined && Number.isFinite(opts.l3PlaySeconds)) {
      extraHeaders['x-sandbox-l3-play-seconds'] = String(Math.round(opts.l3PlaySeconds));
    }

    const { data } = await this.requestJson<SubmitReviewResponse>({
      method: 'POST',
      pathOrUrl: '/v1/reviews',
      authMode: 'tenant',
      jsonBody: payload,
      idempotencyKey,
      extraHeaders,
    });
    return data;
  }

  async getReview(reviewId: string): Promise<ReviewReport> {
    const { data } = await this.requestJson<ReviewReport>({
      method: 'GET',
      pathOrUrl: `/v1/reviews/${encodeURIComponent(reviewId)}`,
      authMode: 'tenant',
    });
    return data;
  }

  async listReviews(query: ListReviewsQuery = {}): Promise<Record<string, unknown>> {
    const sp = new URLSearchParams();
    if (query.game_id) sp.set('game_id', query.game_id);
    if (query.status) sp.set('status', query.status);
    if (query.limit !== undefined) sp.set('limit', String(query.limit));
    if (query.cursor) sp.set('cursor', query.cursor);
    const qs = sp.toString();
    const { data } = await this.requestJson<Record<string, unknown>>({
      method: 'GET',
      pathOrUrl: `/v1/reviews${qs ? `?${qs}` : ''}`,
      authMode: 'tenant',
    });
    return data;
  }

  async getReviewEvents(reviewId: string, afterSeq = 0): Promise<{ format: 'json' | 'sse'; events: Array<Record<string, unknown>>; raw?: unknown }> {
    const { res, requestId } = await this.requestRaw({
      method: 'GET',
      pathOrUrl: `/v1/reviews/${encodeURIComponent(reviewId)}/events?after_seq=${encodeURIComponent(String(afterSeq))}`,
      authMode: 'tenant',
      accept: 'application/json, text/event-stream',
    });
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    const text = await res.text();
    if (ct.includes('text/event-stream')) {
      return { format: 'sse', events: parseSseEvents(text) };
    }
    try {
      const parsed = JSON.parse(text);
      const events = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.events)
          ? parsed.events
          : Array.isArray(parsed?.items)
            ? parsed.items
            : [];
      return { format: 'json', events, raw: parsed };
    } catch (err) {
      throw new GameJuryError({
        status: res.status,
        code: 'ERR_INVALID_EVENTS_RESPONSE',
        message: `Failed to parse review events for ${reviewId}.`,
        requestId,
        retryable: false,
        rawBodySnippet: this.scrub(text).slice(0, 600),
        cause: err,
      });
    }
  }

  async waitForReview(reviewId: string, opts: WaitOptions<ReviewReport> = {}): Promise<ReviewReport> {
    const pollIntervalMs = opts.pollIntervalMs ?? 2000;
    const timeoutMs = opts.timeoutMs ?? 180_000;
    const deadline = Date.now() + timeoutMs;
    let pollCount = 0;

    for (;;) {
      pollCount++;
      const report = await this.getReview(reviewId);
      const st = String(report.status || '').toLowerCase();

      // GameJury `GET /v1/reviews/:id` synthesizes an interim report with `status: "manual_review_pending"`,
      // `completed_at: null`, and empty gates/rubric/hints while `row.report_json` is still NULL (in-flight).
      // Cross-check `/v1/reviews/:id/events` so we never exit polling prematurely while L0/L1/L2/L3 is still running.
      let effectiveStatus = st;
      let isInterimInFlight = false;
      const looksLikeInterimFallback =
        st === 'manual_review_pending'
        && !report.completed_at
        && (!Array.isArray(report.hard_gates) || report.hard_gates.length === 0)
        && (!Array.isArray(report.rubric_scores) || report.rubric_scores.length === 0)
        && (!Array.isArray(report.remediation_hints) || report.remediation_hints.length === 0);

      if (looksLikeInterimFallback) {
        try {
          const evRes = await this.getReviewEvents(reviewId, 0);
          const lastEv = evRes.events.length ? evRes.events[evRes.events.length - 1] : null;
          const evStatus = String(lastEv?.status || lastEv?.event || '').toLowerCase();
          if (evStatus && IN_PROGRESS_REVIEW_STATUSES.has(evStatus)) {
            effectiveStatus = evStatus;
            isInterimInFlight = true;
          } else if (evStatus && TERMINAL_REVIEW_STATUSES.has(evStatus)) {
            // Terminal transition landed between `getReview` and `getReviewEvents`; re-fetch once for finalized report_json.
            const fresh = await this.getReview(reviewId);
            opts.onPoll?.(fresh, pollCount);
            return fresh;
          }
        } catch {
          // If events lookup fails transiently, fall through to normal terminal check
        }
      }

      opts.onPoll?.(isInterimInFlight ? { ...report, status: effectiveStatus } : report, pollCount);

      if (!isInterimInFlight && (TERMINAL_REVIEW_STATUSES.has(st) || (!IN_PROGRESS_REVIEW_STATUSES.has(st) && Boolean(report.verdict)))) {
        return report;
      }
      if (Date.now() >= deadline) {
        throw new GameJuryError({
          status: 504,
          code: 'ERR_REVIEW_POLL_TIMEOUT',
          message: `Review ${reviewId} did not reach a terminal status within ${timeoutMs}ms (last status: ${effectiveStatus}).`,
          retryable: true,
        });
      }
      await this.sleepImpl(pollIntervalMs);
    }
  }

  /** Strictly creator-safe feedback endpoint. Never expose `platform_internal` evidence to creators. */
  async getCreatorFeedback(reviewId: string): Promise<Record<string, unknown>> {
    const { data } = await this.requestJson<Record<string, unknown>>({
      method: 'GET',
      pathOrUrl: `/v1/reviews/${encodeURIComponent(reviewId)}/creator-feedback`,
      authMode: 'tenant',
    });
    return data;
  }

  async getReviewEvidence(reviewId: string, audience: EvidenceAudience = 'platform_internal'): Promise<Record<string, unknown>> {
    const { data } = await this.requestJson<Record<string, unknown>>({
      method: 'GET',
      pathOrUrl: `/v1/reviews/${encodeURIComponent(reviewId)}/evidence?audience=${encodeURIComponent(audience)}`,
      authMode: 'tenant',
    });
    return data;
  }

  /**
   * Fetches a short-lived signed evidence or sanitized artifact blob URL (TTL <= 300s).
   * Callers MUST NOT persist the signed URL; always refresh via `getCreatorFeedback`, `getReviewEvidence`, or `getSanitize`.
   */
  async fetchSignedBlob(blobUrl: string, opts: { includeBearer?: boolean } = {}): Promise<BlobDownloadResult> {
    const resolved = this.resolveServiceUrl(blobUrl);
    const parsed = new URL(resolved);
    const isGameJuryServiceHost = parsed.origin === this.baseOrigin || parsed.pathname.startsWith('/v1/');
    const hasQuerySig = parsed.searchParams.has('sig');
    const authMode = !isGameJuryServiceHost
      ? 'none'
      : opts.includeBearer === true
        ? 'tenant'
        : opts.includeBearer === false || hasQuerySig
          ? 'sandbox_admin_only'
          : 'optional_tenant';
    const { res, requestId } = await this.requestRaw({
      method: 'GET',
      pathOrUrl: resolved,
      authMode,
      accept: '*/*',
    });
    const buf = new Uint8Array(await res.arrayBuffer());
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
    return {
      status: res.status,
      bytes: buf,
      contentType: res.headers.get('content-type'),
      cacheControl: res.headers.get('cache-control'),
      csp: res.headers.get('content-security-policy'),
      requestId,
      headers,
    };
  }

  async cancelReview(reviewId: string, reason?: string): Promise<Record<string, unknown>> {
    const { data } = await this.requestJson<Record<string, unknown>>({
      method: 'POST',
      pathOrUrl: `/v1/reviews/${encodeURIComponent(reviewId)}/cancel`,
      authMode: 'tenant',
      jsonBody: reason ? { reason } : {},
      allowRetry: false,
    });
    return data;
  }

  async appealReview(reviewId: string, input: AppealReviewInput): Promise<Record<string, unknown>> {
    if (!input.supplementary_upload_id || /^https?:\/\//i.test(input.supplementary_upload_id)) {
      throw new GameJuryError({
        status: 400,
        code: 'ERR_INVALID_APPEAL_UPLOAD_ID',
        message: 'Appeal requires a valid supplementary_upload_id; arbitrary external URLs are forbidden.',
        retryable: false,
      });
    }
    const { data } = await this.requestJson<Record<string, unknown>>({
      method: 'POST',
      pathOrUrl: `/v1/reviews/${encodeURIComponent(reviewId)}/appeal`,
      authMode: 'tenant',
      jsonBody: input,
      allowRetry: false,
    });
    return data;
  }

  async purgeReview(reviewId: string): Promise<Record<string, unknown>> {
    const { data } = await this.requestJson<Record<string, unknown>>({
      method: 'DELETE',
      pathOrUrl: `/v1/reviews/${encodeURIComponent(reviewId)}`,
      authMode: 'tenant',
      allowRetry: false,
    });
    return data;
  }

  // ---- Chain B: Native CDR Sanitize API ----

  async submitSanitize(
    payload: SubmitSanitizeInput,
    opts: SubmitSanitizeOptions = {},
  ): Promise<{ status: number; report: SanitizeReport; requestId: string | null }> {
    const idempotencyKey = opts.idempotencyKey === null
      ? undefined
      : (opts.idempotencyKey || crypto.randomUUID());

    const { status, data, requestId } = await this.requestJson<SanitizeReport & {
      result?: SanitizeReport | null;
      report?: SanitizeReport | null;
    }>({
      method: 'POST',
      pathOrUrl: '/v1/sanitize',
      authMode: 'tenant',
      jsonBody: payload,
      idempotencyKey,
      extraHeaders: opts.extraHeaders,
    });
    // GameJury `POST /v1/sanitize` wraps sync 200 OK full reports inside `data.result` (and null on async 202).
    const report = data && typeof data.result === 'object' && data.result !== null
      ? { ...data.result, sanitize_id: data.result.sanitize_id || data.sanitize_id }
      : data && typeof data.report === 'object' && data.report !== null
        ? { ...data.report, sanitize_id: data.report.sanitize_id || data.sanitize_id }
        : data;
    return { status, report, requestId };
  }

  /**
   * Submits a CDR sanitize job and transparently handles BOTH sync `200 OK` (reads `result`)
   * and async `202 Accepted` (polls `GET /v1/sanitize/:id` until terminal status, e.g. on Cloud Run cold start).
   */
  async submitAndWaitSanitize(
    payload: SubmitSanitizeInput,
    opts: SubmitSanitizeOptions & WaitOptions<SanitizeReport> = {},
  ): Promise<{ httpStatus: number; polled: boolean; report: SanitizeReport; requestId: string | null }> {
    const res = await this.submitSanitize(payload, {
      idempotencyKey: opts.idempotencyKey,
      extraHeaders: opts.extraHeaders,
    });
    const st = String(res.report?.status || '').toLowerCase();
    const syncCompleted = res.status === 200
      && TERMINAL_SANITIZE_STATUSES.has(st)
      && Boolean(res.report?.security_report || res.report?.verdict);
    if (syncCompleted || !res.report?.sanitize_id) {
      return { httpStatus: res.status, polled: false, report: res.report, requestId: res.requestId };
    }
    const finalReport = await this.waitForSanitize(res.report.sanitize_id, {
      pollIntervalMs: opts.pollIntervalMs,
      timeoutMs: opts.timeoutMs,
      onPoll: opts.onPoll,
    });
    return { httpStatus: res.status, polled: true, report: finalReport, requestId: res.requestId };
  }

  async getSanitize(sanitizeId: string): Promise<SanitizeReport> {
    const { data } = await this.requestJson<SanitizeReport>({
      method: 'GET',
      pathOrUrl: `/v1/sanitize/${encodeURIComponent(sanitizeId)}`,
      authMode: 'tenant',
    });
    return data;
  }

  async waitForSanitize(sanitizeId: string, opts: WaitOptions<SanitizeReport> = {}): Promise<SanitizeReport> {
    const pollIntervalMs = opts.pollIntervalMs ?? 1500;
    const timeoutMs = opts.timeoutMs ?? 120_000;
    const deadline = Date.now() + timeoutMs;
    let pollCount = 0;

    for (;;) {
      pollCount++;
      const report = await this.getSanitize(sanitizeId);
      opts.onPoll?.(report, pollCount);
      const st = String(report.status || '').toLowerCase();
      if (TERMINAL_SANITIZE_STATUSES.has(st)) {
        return report;
      }
      if (Date.now() >= deadline) {
        throw new GameJuryError({
          status: 504,
          code: 'ERR_SANITIZE_POLL_TIMEOUT',
          message: `Sanitize job ${sanitizeId} did not complete within ${timeoutMs}ms (last status: ${report.status}).`,
          retryable: true,
        });
      }
      await this.sleepImpl(pollIntervalMs);
    }
  }

  async downloadSanitizedArtifact(downloadUrl: string): Promise<BlobDownloadResult> {
    return this.fetchSignedBlob(downloadUrl);
  }

  async purgeSanitize(sanitizeId: string): Promise<Record<string, unknown>> {
    const { data } = await this.requestJson<Record<string, unknown>>({
      method: 'DELETE',
      pathOrUrl: `/v1/sanitize/${encodeURIComponent(sanitizeId)}`,
      authMode: 'tenant',
      allowRetry: false,
    });
    return data;
  }
}

/** Builds a `GameJuryClient` from HearthCade Worker `Env` (never hardcodes secrets). */
export function createGameJuryClientFromEnv(
  env: Partial<Pick<
    Env,
    | 'GAMEJURY_API_BASE_URL'
    | 'GAMEJURY_CF_ACCESS_CLIENT_ID'
    | 'GAMEJURY_CF_ACCESS_CLIENT_SECRET'
    | 'GAMEJURY_SANDBOX_ADMIN_SECRET'
    | 'GAMEJURY_API_KEY'
  >>,
  extra: Omit<GameJuryClientConfig, 'baseUrl' | 'cfAccessClientId' | 'cfAccessClientSecret' | 'sandboxAdminSecret' | 'apiKey'> = {},
): GameJuryClient {
  return new GameJuryClient({
    baseUrl: env.GAMEJURY_API_BASE_URL || DEFAULT_GAMEJURY_SANDBOX_BASE_URL,
    cfAccessClientId: env.GAMEJURY_CF_ACCESS_CLIENT_ID,
    cfAccessClientSecret: env.GAMEJURY_CF_ACCESS_CLIENT_SECRET,
    sandboxAdminSecret: env.GAMEJURY_SANDBOX_ADMIN_SECRET,
    apiKey: env.GAMEJURY_API_KEY,
    ...extra,
  });
}
