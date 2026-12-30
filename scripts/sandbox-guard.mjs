// Shared production-isolation guard for all Sandbox ops scripts (deploy, seed, reset, verify-dce).
// Aborts immediately with exit code 2 if any target URL, Wrangler config, resource ID, or secret touches production
// or legacy `gcp-staging`, or reintroduces removed legacy payout/tax/identity configuration on Stripe Connect + USD.
import { readFileSync } from 'node:fs';

export const PROD_HOSTS = new Set([
  'hearthcade.com',
  'www.hearthcade.com',
  'creator.hearthcade.com',
  'admin.hearthcade.com',
]);

export const FORBIDDEN_WORKER_NAMES = new Set([
  'game-creator-platform',
  'hearthcade-assistant',
  'hearthcade-compute',
  'gcp-staging',
  'gcp-games-dispatch',
  'gcp-games-outbound',
]);

export const FORBIDDEN_D1_NAMES = new Set(['gcp-db', 'gcp-staging-db']);
export const FORBIDDEN_D1_IDS = new Set([
  '111e0b7d-ed5f-4e81-97bd-8ba0444e54bf',
  '9515f845-fe1a-4f43-879a-e0ae9761fda1',
]);

export const FORBIDDEN_R2_BUCKETS = new Set(['gcp-games', 'gcp-staging-games']);
export const FORBIDDEN_KV_IDS = new Set([
  'd573f7e6dbe34a35993fd1ac678687c0',
  '64f5549cd4be46db9a7d80f9cbb45be4',
]);
export const FORBIDDEN_RL_NAMESPACES = new Set([
  '4201', '4202', '4203', '4204', '4205',
  '5201', '5202', '5203', '5204', '5205',
]);
export const FORBIDDEN_AI_GATEWAY_IDS = new Set(['hearthcade']);
export const FORBIDDEN_CF_ACCESS_AUDS = new Set([
  'b608e597228222f7481efc56b23b727c031446ac26f427682eec71c7558cc4c5',
]);

export function isValidSandboxAiGatewayId(id) {
  const s = String(id || '').trim();
  return (
    s.length > '-sandbox'.length &&
    s.endsWith('-sandbox') &&
    !FORBIDDEN_AI_GATEWAY_IDS.has(s.toLowerCase()) &&
    /^[a-z0-9][a-z0-9_-]*-sandbox$/i.test(s)
  );
}

export const PLACEHOLDER_D1_ID = '00000000-0000-0000-0000-000000000001';
export const PLACEHOLDER_KV_ID = '00000000000000000000000000000001';

/** Strip // and /* *\/ comments (outside strings) and trailing commas from JSONC so JSON.parse handles Wrangler configs. */
export function parseJsonc(text) {
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; out += ch; continue; }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
      continue;
    }
    out += ch;
  }
  return JSON.parse(out.replace(/,\s*([}\]])/g, '$1'));
}

export function readJsoncFile(path) {
  return parseJsonc(readFileSync(path, 'utf8'));
}

/** Validates that a target URL is strictly a Sandbox (or local test) origin — NEVER production or gcp-staging. */
export function assertSandboxUrl(rawUrl, label = 'URL') {
  let u;
  try { u = new URL(String(rawUrl || '')); } catch {
    const err = new Error(`REFUSED: Invalid ${label}: "${rawUrl}"`);
    err.exitCode = 2;
    throw err;
  }
  const host = u.hostname.toLowerCase();
  if (PROD_HOSTS.has(host)) {
    const err = new Error(`REFUSED: ${label} (${rawUrl}) targets production host "${host}".`);
    err.exitCode = 2;
    throw err;
  }
  if (host.endsWith('.hearthcade.app') && !host.endsWith('--sandbox.hearthcade.app')) {
    const err = new Error(`REFUSED: ${label} (${rawUrl}) targets production game host "${host}".`);
    err.exitCode = 2;
    throw err;
  }
  if (/^gcp-staging\b/i.test(host) || host.includes('gcp-staging.')) {
    const err = new Error(`REFUSED: ${label} (${rawUrl}) targets legacy gcp-staging host "${host}".`);
    err.exitCode = 2;
    throw err;
  }
  return u;
}

/** Validates environment variables for live-credential contamination (Stripe Connect + USD). */
export function assertNoLiveSecrets(env = process.env) {
  const issues = [];
  const stripeKey = String(env.STRIPE_SECRET_KEY || '');
  if (/^(sk|rk)_live_/.test(stripeKey)) issues.push('STRIPE_SECRET_KEY has live prefix (sk_live_/rk_live_)');
  if (issues.length) {
    const err = new Error(`REFUSED (live credentials detected): ${issues.join('; ')}`);
    err.exitCode = 2;
    throw err;
  }
}

/** Validates a parsed Wrangler Sandbox config object has zero production or gcp-staging overlap. */
export function assertSandboxConfig(cfg, configLabel = 'wrangler.sandbox.jsonc', opts = {}) {
  const issues = [];
  if (!cfg || typeof cfg !== 'object') issues.push('config is empty');
  if (FORBIDDEN_WORKER_NAMES.has(cfg.name)) issues.push(`worker name "${cfg.name}" is forbidden`);
  if (!String(cfg.name || '').endsWith('-sandbox')) issues.push(`worker name "${cfg.name}" must end with "-sandbox"`);
  if (cfg.define?.__HC_STAGE__ !== '"sandbox"') issues.push(`define.__HC_STAGE__ must be '"sandbox"', got ${JSON.stringify(cfg.define?.__HC_STAGE__)}`);
  if (cfg.send_email && cfg.send_email.length) issues.push('send_email binding must be omitted in sandbox');
  const vars = cfg.vars || {};
  const hasAiBinding = Boolean(cfg.ai && (typeof cfg.ai !== 'object' || Object.keys(cfg.ai).length > 0));
  const hasGatewayVar = Object.prototype.hasOwnProperty.call(vars, 'AI_GATEWAY_ID');
  const gwId = hasGatewayVar ? String(vars.AI_GATEWAY_ID ?? '').trim() : '';
  if (hasAiBinding && (!hasGatewayVar || !isValidSandboxAiGatewayId(gwId))) {
    issues.push('ai binding in sandbox requires vars.AI_GATEWAY_ID ending with "-sandbox" (and differing from prod "hearthcade")');
  }
  if (hasGatewayVar && !isValidSandboxAiGatewayId(gwId)) {
    issues.push(`vars.AI_GATEWAY_ID "${gwId}" must end with "-sandbox" and must not be prod "hearthcade"`);
  }
  if ((String(cfg.name || '').includes('assistant') || String(configLabel || '').includes('assistant')) && Array.isArray(cfg.triggers?.crons) && cfg.triggers.crons.length > 0) {
    issues.push(`assistant sandbox config must keep triggers.crons empty (got ${JSON.stringify(cfg.triggers.crons)})`);
  }
  if (String(cfg.name || '').includes('compute') || String(configLabel || '').includes('compute')) {
    if (cfg.workers_dev !== false) issues.push('compute sandbox config must set workers_dev: false');
    if (cfg.preview_urls !== false) issues.push('compute sandbox config must set preview_urls: false');
    if (Array.isArray(cfg.routes) && cfg.routes.length > 0) issues.push('compute sandbox config must have zero routes');
    if (hasAiBinding) issues.push('compute sandbox config must omit ai binding');
    if (Array.isArray(cfg.triggers?.crons) && cfg.triggers.crons.length > 0) {
      issues.push(`compute sandbox config must keep triggers.crons empty (got ${JSON.stringify(cfg.triggers.crons)})`);
    }
  }
  if (cfg.browser && (typeof cfg.browser !== 'object' || Object.keys(cfg.browser).length > 0)) issues.push('browser binding must be omitted in sandbox (zero real billing)');
  if (Array.isArray(cfg.vectorize) && cfg.vectorize.length > 0) issues.push('vectorize binding must be omitted in sandbox (zero real billing)');
  if (cfg.queues && ((Array.isArray(cfg.queues.producers) && cfg.queues.producers.length > 0) || (Array.isArray(cfg.queues.consumers) && cfg.queues.consumers.length > 0))) {
    issues.push('queues binding must be omitted in sandbox (zero real billing)');
  }
  if (Array.isArray(cfg.hyperdrive) && cfg.hyperdrive.length > 0) issues.push('hyperdrive binding must be omitted in sandbox (zero real billing)');
  if (Array.isArray(cfg.analytics_engine_datasets) && cfg.analytics_engine_datasets.length > 0) {
    issues.push('analytics_engine_datasets binding must be omitted in sandbox (zero real billing)');
  }

  for (const r of cfg.routes || []) {
    const p = String(r.pattern || '').toLowerCase();
    if (PROD_HOSTS.has(p) || p === '*.hearthcade.app/*') issues.push(`route "${r.pattern}" overlaps production`);
  }
  for (const db of cfg.d1_databases || []) {
    if (FORBIDDEN_D1_NAMES.has(db.database_name)) issues.push(`D1 database_name "${db.database_name}" is forbidden`);
    if (FORBIDDEN_D1_IDS.has(db.database_id)) issues.push(`D1 database_id "${db.database_id}" is forbidden`);
    if (opts.requireProvisionedIds && db.database_id === PLACEHOLDER_D1_ID) {
      issues.push(`D1 database_id is still placeholder ${PLACEHOLDER_D1_ID} (provision gcp-sandbox-db first)`);
    }
  }
  for (const b of cfg.r2_buckets || []) {
    if (FORBIDDEN_R2_BUCKETS.has(b.bucket_name)) issues.push(`R2 bucket_name "${b.bucket_name}" is forbidden`);
  }
  for (const kv of cfg.kv_namespaces || []) {
    if (FORBIDDEN_KV_IDS.has(kv.id)) issues.push(`KV namespace id "${kv.id}" is forbidden`);
    if (opts.requireProvisionedIds && kv.id === PLACEHOLDER_KV_ID) {
      issues.push(`KV namespace id is still placeholder ${PLACEHOLDER_KV_ID} (provision gcp-sandbox-oauth first)`);
    }
  }
  for (const rl of cfg.ratelimits || []) {
    if (FORBIDDEN_RL_NAMESPACES.has(String(rl.namespace_id))) issues.push(`ratelimit namespace_id "${rl.namespace_id}" overlaps prod/staging`);
  }
  for (const svc of cfg.services || []) {
    if (FORBIDDEN_WORKER_NAMES.has(svc.service)) issues.push(`service binding "${svc.binding}" points to non-sandbox worker "${svc.service}"`);
  }

  for (const k of ['PUBLIC_ORIGIN', 'CREATOR_ORIGIN', 'ADMIN_ORIGIN', 'PLAY_ORIGIN']) {
    if (vars[k]) {
      try { assertSandboxUrl(vars[k], `vars.${k}`); } catch (e) { issues.push(e.message); }
    }
  }
  if (vars.GAMES_BUCKET && FORBIDDEN_R2_BUCKETS.has(vars.GAMES_BUCKET)) issues.push(`vars.GAMES_BUCKET "${vars.GAMES_BUCKET}" is forbidden`);
  if (vars.CF_ACCESS_AUD) {
    const auds = String(vars.CF_ACCESS_AUD).split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
    for (const aud of auds) {
      if (FORBIDDEN_CF_ACCESS_AUDS.has(aud)) {
        issues.push(`vars.CF_ACCESS_AUD "${aud}" overlaps production admin Access AUD`);
      }
    }
  }
  if ('CF_API_TOKEN' in vars) issues.push('vars.CF_API_TOKEN must be omitted in sandbox');
  if ('VERIFIER_URL' in vars) issues.push('vars.VERIFIER_URL must be omitted in sandbox');
  if ('WISE_API_BASE' in vars) issues.push('vars.WISE_API_BASE is forbidden on Stripe Connect + USD sandbox');
  if ('TAXBANDITS_ENV' in vars) issues.push('vars.TAXBANDITS_ENV is forbidden on Stripe Connect + USD sandbox');

  if (issues.length) {
    const err = new Error(`REFUSED (${configLabel} failed sandbox guard):\n  - ${issues.join('\n  - ')}`);
    err.exitCode = 2;
    throw err;
  }
  return true;
}

export function guardOrExit(fn) {
  try {
    return fn();
  } catch (e) {
    console.error(e?.message || e);
    process.exit(e?.exitCode || 2);
  }
}
