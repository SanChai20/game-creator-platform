// The AI layer: every model call on the platform goes through here.
//
//   - A task (AI_TASKS) names what the call is for, the kind of call (a decision or a piece of text), the models to try
//     in order, how long to wait and the most calls a day. The admin can swap a task's models without a deploy (setting
//     ai_models, "task=model,model" per line); a model id picks its provider by its prefix (PROVIDERS), so another
//     provider is one more entry there.
//   - A busy, failing or silent model is passed over for the next one in the task's list. When none answers, the caller
//     gets null: every feature that uses AI also works without it, only without the hint.
//   - Every call is logged (ai_calls): task, model, which attempt, time, tokens and the cost by the published price.
//
// Nothing here decides on its own: decisions about money, accounts or takedowns stay with people. Text written by players
// or creators goes to a model only as data (in the state of a decision, or a user message marked as data), never as
// instructions, and what comes back is shown to a person or reduced to a number.
import type { Env } from './env';
import { runAi } from './ai-gateway';
import type {} from './sandbox/stage';

// prices, tasks and their model chains live in ./ai-models (shared with the assistant Worker)
export { PRICES, costMicro, AI_TASKS, isTask, parseModelOverrides, chainFor, MODEL_CAPS, MAX_CHAIN, capsOf, type TaskKind, type AiTask, type TaskId } from './ai-models';
import { AI_TASKS, isTask, PRICES, costMicro, capsOf, chainFor, parseModelOverrides, type TaskId, type AiTask } from './ai-models';

/** The models a task tries, in order: the admin's choice when there is one, else the task's own list. */
export async function modelsFor(env: Env, task: TaskId): Promise<string[]> {
  const { getSettings } = await import('./settings');
  const s = await getSettings(env).catch(() => null);
  return chainFor((s as any)?.ai_models, task);
}

// ----- providers ----------------------------------------------------------------------------------------------------
export interface CallResult { out: any; tokensIn: number; tokensOut: number; provider?: string }
export interface Provider {
  id: string;
  matches: (model: string) => boolean;
  available: (env: Env) => boolean;
  decide: (env: Env, model: string, input: { state: unknown; questions: Record<string, Question> } & Record<string, unknown>, task?: TaskId) => Promise<CallResult>;
  text: (env: Env, model: string, messages: { role: 'system' | 'user' | 'assistant'; content: string }[], maxTokens: number, task?: TaskId) => Promise<CallResult & { text: string | null }>;
}
const usageOf = (out: any) => {
  const u = out?.usage || {};
  return { tokensIn: Number(u.prompt_tokens ?? u.input_tokens ?? 0) || 0, tokensOut: Number(u.completion_tokens ?? u.output_tokens ?? 0) || 0 };
};
export const textOf = (out: any): string | null => {
  const text = out?.choices?.[0]?.message?.content ?? out?.response ?? out?.translated_text
    ?? (Array.isArray(out?.output) ? out.output.flatMap((o: any) => o?.content || []).map((c: any) => c?.text || '').join('') : null);
  return typeof text === 'string' && text.trim() ? text.trim() : null;
};

/** Up to n items spread evenly over the list, first and last included, in order. */
export function spread<T>(list: T[], n: number): T[] {
  if (list.length <= n) return list.slice();
  if (n <= 1) return list.slice(0, Math.max(0, n));
  return Array.from({ length: n }, (_, i) => list[Math.round(i * (list.length - 1) / (n - 1))]);
}
/**
 * A decision request cut to what this model takes (MODEL_CAPS): a model that takes no video gets none, and as many of the
 * images as it takes, spread across them. So one request with a video and every frame can go down a chain of models.
 */
export function fitInput(model: string, input: Record<string, unknown>): Record<string, unknown> {
  const caps = capsOf(model), out = { ...input };
  if (!caps.video) { delete out.videos; delete out.audio; }
  if (Array.isArray(out.images)) { out.images = spread(out.images as unknown[], caps.images); if (!(out.images as unknown[]).length) delete out.images; }
  return out;
}

const workersAi: Provider = {
  id: 'workers-ai',
  matches: (m) => m.startsWith('@cf/') || m.startsWith('@hf/'),
  available: (env) => ((typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') || !!env.AI) && env.DEPLOY_DRIVER !== 'local',
  // every call goes through the HearthCade AI Gateway when AI_GATEWAY_ID names one (src/ai-gateway.ts)
  async decide(env, model, input, task) {
    // the decision models take their short name in the body ("clef", "clef-flash", "clef-omni")
    const out = await runAi(env, model, { model: model.split('/').pop(), ...fitInput(model, input) }, { app: 'platform', task: task || '' });
    const provider = (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox' && out?.sandbox_mock) ? 'sandbox-mock' : 'workers-ai';
    return { out, provider, ...usageOf(out) };
  },
  async text(env, model, messages, maxTokens, task) {
    const req: Record<string, unknown> = { messages, max_tokens: maxTokens };
    if (/gpt-oss/.test(model)) req.reasoning = { effort: 'low' };
    else req.chat_template_kwargs = { enable_thinking: false };
    const out = await runAi(env, model, req, { app: 'platform', task: task || '' });
    const provider = (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox' && out?.sandbox_mock) ? 'sandbox-mock' : 'workers-ai';
    return { out, text: textOf(out), provider, ...usageOf(out) };
  },
};
/** Every provider the layer can route to, by model id prefix. Add one here to use another provider's models. */
export const PROVIDERS: Provider[] = [workersAi];
export const providerOf = (model: string) => PROVIDERS.find((p) => p.matches(model)) || null;

// ----- logging and the unified atomic daily cap --------------------------------------------------------------------
const day = (at = Date.now()) => new Date(at).toISOString().slice(0, 10);
async function logCall(env: Env, r: { task: string; model: string; provider: string; attempt: number; ok: boolean; ms: number; tokensIn: number; tokensOut: number; error?: string }) {
  const provider = (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox')
    ? (r.provider === 'workers-ai' ? 'workers-ai' : 'sandbox-mock')
    : r.provider;
  const cost = (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox' && provider === 'sandbox-mock')
    ? 0
    : costMicro(r.model, r.tokensIn, r.tokensOut);
  await env.DB.prepare('INSERT INTO ai_calls (at, task, model, provider, attempt, ok, ms, tokens_in, tokens_out, cost_micro, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(Date.now(), r.task, r.model, provider, r.attempt, r.ok ? 1 : 0, Math.round(r.ms), r.tokensIn, r.tokensOut, cost, r.error ? r.error.slice(0, 300) : null).run().catch(() => {});
}

export interface BudgetOpts { day?: string; scope?: string; cap?: number; requireAi?: boolean; owner?: string | null }
interface BudgetSpec {
  enabled: boolean;
  purpose: string;
  poolLike: string | null;
  cap: number;
}

const CONTENT_PURPOSES = new Set(['content_review', 'content_cover', 'content_cover_video']);
const DUP_PURPOSES = new Set(['dup_judge', 'dup_judge_flash', 'copy_judge', 'copy_judge_flash']);

async function resolveBudgetSpec(env: Env, taskOrPurpose: string, opts: BudgetOpts = {}): Promise<BudgetSpec> {
  if (!env.DB) return { enabled: false, purpose: taskOrPurpose, poolLike: null, cap: 0 };
  if (CONTENT_PURPOSES.has(taskOrPurpose)) {
    const { getSettings } = await import('./settings');
    const s = await getSettings(env).catch(() => null);
    const ok = !!s?.content_check && !!env.AI && env.DEPLOY_DRIVER !== 'local';
    const purpose = opts.scope ? `${taskOrPurpose}:${opts.scope}` : taskOrPurpose;
    return { enabled: ok, purpose, poolLike: opts.scope ? null : 'content%', cap: opts.cap ?? (s?.content_ai_daily || 0) };
  }
  if (DUP_PURPOSES.has(taskOrPurpose)) {
    const { getSettings } = await import('./settings');
    const s = await getSettings(env).catch(() => null);
    const ok = !!s?.dup_ai && !!env.AI && env.DEPLOY_DRIVER !== 'local';
    const norm = taskOrPurpose === 'copy_judge' ? 'dup_judge' : taskOrPurpose === 'copy_judge_flash' ? 'dup_judge_flash' : taskOrPurpose;
    const purpose = opts.scope ? `${norm}:${opts.scope}` : norm;
    return { enabled: ok, purpose, poolLike: opts.scope ? null : 'dup%', cap: opts.cap ?? (s?.dup_ai_daily || 0) };
  }
  const baseCap = opts.cap ?? (isTask(taskOrPurpose) ? AI_TASKS[taskOrPurpose].daily : 0);
  const purpose = opts.scope ? `task:${taskOrPurpose}:${opts.scope}` : `task:${taskOrPurpose}`;
  const aiOk = opts.requireAi ? (!!env.AI && env.DEPLOY_DRIVER !== 'local') : true;
  return { enabled: aiOk && baseCap > 0, purpose, poolLike: null, cap: baseCap };
}

/** True when the task/purpose still has daily AI budget remaining (non-consuming pre-check). */
export async function hasBudget(env: Env, task: TaskId | string, opts: BudgetOpts = {}): Promise<boolean> {
  const spec = await resolveBudgetSpec(env, task, opts);
  if (!spec.enabled || !(spec.cap > 0)) return false;
  const d = opts.day || day();
  if (spec.poolLike) {
    const r = await env.DB.prepare('SELECT COALESCE(SUM(calls), 0) AS calls FROM ai_usage WHERE day = ? AND purpose LIKE ?')
      .bind(d, spec.poolLike).first<{ calls: number }>().catch(() => null);
    return !r || Number(r.calls) < spec.cap;
  }
  const r = await env.DB.prepare('SELECT calls FROM ai_usage WHERE day = ? AND purpose = ?')
    .bind(d, spec.purpose).first<{ calls: number }>().catch(() => null);
  return !r || Number(r.calls) < spec.cap;
}

/** The most AI calls of one kind one account takes from a day's shared pool: a tenth of it, at least 20 (review 2026-12-15 Z11). */
export const aiOwnerCap = (pool: number) => Math.max(20, Math.ceil(pool * 0.1));

/**
 * Unified atomic budget check/ledger over `ai_usage`: handles both shared moderation pools (`content*`, `dup*`)
 * with per-account caps (`acct:content:<owner>`, `acct:dup:<owner>`), and per-task / per-scope caps
 * (`task:*`, `task:*:proj:<id>`, `task:*:user:<id>`). Returns false when exhausted or uncountable.
 */
export async function takeBudget(env: Env, task: TaskId | string, opts: BudgetOpts | string = {}): Promise<boolean> {
  const o: BudgetOpts = typeof opts === 'string' ? { day: opts } : opts;
  const spec = await resolveBudgetSpec(env, task, o);
  if (!spec.enabled || !(spec.cap > 0)) return false;
  const d = o.day || day();
  const fail = (e: unknown) => {
    console.error('ai budget could not be counted, no call made', task, String((e as Error)?.message || e).slice(0, 200));
    return null;
  };
  const mine = spec.poolLike && o.owner ? `acct:${spec.poolLike === 'content%' ? 'content' : 'dup'}:${o.owner}` : null;
  if (mine) {
    const ownRes = await env.DB.prepare(
      `INSERT INTO ai_usage (day, purpose, calls) SELECT ?1, ?2, 1 WHERE ?3 > 0
       ON CONFLICT(day, purpose) DO UPDATE SET calls = calls + 1 WHERE calls < ?3`,
    ).bind(d, mine, aiOwnerCap(spec.cap)).run().catch(fail);
    if (!ownRes?.meta?.changes) return false;
  }
  const r = spec.poolLike
    ? await env.DB.prepare(
        `INSERT INTO ai_usage (day, purpose, calls)
         SELECT ?1, ?2, 1 WHERE (SELECT COALESCE(SUM(calls), 0) FROM ai_usage WHERE day = ?1 AND purpose LIKE ?3) < ?4
         ON CONFLICT(day, purpose) DO UPDATE SET calls = calls + 1
         WHERE (SELECT COALESCE(SUM(calls), 0) FROM ai_usage WHERE day = ?1 AND purpose LIKE ?3) < ?4`,
      ).bind(d, spec.purpose, spec.poolLike, spec.cap).run().catch(fail)
    : await env.DB.prepare(
        `INSERT INTO ai_usage (day, purpose, calls) VALUES (?1, ?2, 1)
         ON CONFLICT(day, purpose) DO UPDATE SET calls = calls + 1 WHERE calls < ?3`,
      ).bind(d, spec.purpose, spec.cap).run().catch(fail);
  if (r?.meta?.changes) return true;
  if (mine) {
    await env.DB.prepare('UPDATE ai_usage SET calls = calls - 1 WHERE day = ? AND purpose = ? AND calls > 0')
      .bind(d, mine).run().catch(() => {});
  }
  // a budget that cannot be counted is not a budget: no call (audit R19/E14)
  return false;
}

/** Unified budget entry point for originality / content checks (delegates directly to `takeBudget`). */
export async function aiBudget(env: Env, purpose: string, owner?: string | null): Promise<boolean> {
  return takeBudget(env, purpose, owner ? { owner } : {});
}

export async function refundBudget(env: Env, task: TaskId | string, d = day(), opts: BudgetOpts = {}): Promise<void> {
  const spec = await resolveBudgetSpec(env, task, opts);
  if (!env.DB) return;
  await env.DB.prepare('UPDATE ai_usage SET calls = MAX(0, calls - 1) WHERE day = ? AND purpose = ?')
    .bind(d, spec.purpose).run().catch(() => {});
}

export const isRateLimitError = (msg: string) => /capacity|rate.?limit|too many|\b3040\b|\b429\b|overloaded|busy/i.test(msg);
const busy = (msg: string) => isRateLimitError(msg) || /timed out|timeout/i.test(msg);

export function parseRetryAfterMs(err: unknown, at = Date.now()): number {
  const anyErr = err as { headers?: { get?: (k: string) => string | null } | Record<string, string>; retryAfter?: number; retryAfterMs?: number; message?: string } | null;
  if (typeof anyErr?.retryAfterMs === 'number' && Number.isFinite(anyErr.retryAfterMs)) return Math.max(0, anyErr.retryAfterMs);
  if (typeof anyErr?.retryAfter === 'number' && Number.isFinite(anyErr.retryAfter)) return Math.max(0, anyErr.retryAfter * 1000);
  const h = typeof (anyErr?.headers as any)?.get === 'function'
    ? (anyErr!.headers as { get: (k: string) => string | null }).get('retry-after')
    : (anyErr?.headers as Record<string, string> | undefined)?.['retry-after'] ?? (anyErr?.headers as Record<string, string> | undefined)?.['Retry-After'];
  if (h && String(h).trim()) {
    const n = Number(h);
    if (Number.isFinite(n)) return Math.max(0, n * 1000);
    const ts = Date.parse(String(h));
    if (Number.isFinite(ts)) return Math.max(0, ts - at);
  }
  const msg = String((err as Error)?.message || err || '');
  const m = /\bretry[- ]after[:\s=]+(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds)?\b/i.exec(msg);
  if (m) {
    const val = Number(m[1]);
    if (Number.isFinite(val)) return /ms/i.test(m[2] || '') ? Math.max(0, val) : Math.max(0, val * 1000);
  }
  return 0;
}

const sleepMs = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
const race = <T>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<never>((_, no) => setTimeout(() => no(new Error('timed out')), ms))]);

export interface RunTaskOpts { precharged?: boolean }

/** Runs one task through its models in order; null when AI is off, the cap is reached or no model gave a usable answer. */
async function runTask<T>(env: Env, task: TaskId, attempt: (p: Provider, model: string) => Promise<{ value: T | null; tokensIn: number; tokensOut: number; provider?: string }>, models?: string[], opts: RunTaskOpts = {}): Promise<{ value: T; model: string } | null> {
  if (!env.DB || !AI_TASKS[task]) return null;
  const list = models || await modelsFor(env, task);
  if (!list.some((m) => providerOf(m)?.available(env))) return null;
  const d = day();
  if (!opts.precharged && !(await takeBudget(env, task, { day: d }))) { console.warn('ai task over its daily cap', task); return null; }
  let invoked = false;
  let anySettled = false;
  for (let i = 0; i < list.length; i++) {
    const model = list[i], p = providerOf(model);
    if (!p || !p.available(env)) continue;
    invoked = true;
    const t0 = Date.now();
    try {
      const r = await race(attempt(p, model), AI_TASKS[task].timeoutMs);
      anySettled = true;
      await logCall(env, { task, model, provider: r.provider || p.id, attempt: i, ok: r.value !== null, ms: Date.now() - t0, tokensIn: r.tokensIn, tokensOut: r.tokensOut, error: r.value === null ? 'unusable answer' : undefined });
      if (r.value !== null) return { value: r.value, model };
    } catch (e) {
      const msg = String((e as Error)?.message || e);
      const errProvider = (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox')
        ? ((e as { sandboxRealAi?: boolean })?.sandboxRealAi ? p.id : 'sandbox-mock')
        : p.id;
      await logCall(env, { task, model, provider: errProvider, attempt: i, ok: false, ms: Date.now() - t0, tokensIn: 0, tokensOut: 0, error: msg });
      if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') {
        if ((await import('./sandbox/ai')).isSandboxAiTerminalError(e)) break;
      }
      if (isRateLimitError(msg) && i + 1 < list.length) {
        const wait = Math.min(3000, parseRetryAfterMs(e));
        if (wait > 0) await sleepMs(wait);
      }
      if (!busy(msg)) console.error('ai call failed', task, model, msg.slice(0, 200));
    }
  }
  if (!invoked || !anySettled) await refundBudget(env, task, d);
  return null;
}

// ----- decisions ----------------------------------------------------------------------------------------------------
// Cloudflare's decision models take a state and typed questions and return a probability for every allowed answer, so
// nothing has to be parsed out of prose. They bill input tokens only.
export const DECISION_MODELS = {
  clef: '@cf/cloudflare/clef',
  'clef-flash': '@cf/cloudflare/clef-flash',
} as const;
export type DecisionModel = keyof typeof DECISION_MODELS;
export type Question =
  | { type: 'noul'; instructions: string; criteria?: { true?: string; false?: string } }
  | { type: 'choice'; instructions: string; criteria: Record<string, string | null> };
export type Answer =
  | { type: 'noul'; noul: number }
  | { type: 'choice'; choice: string; probabilities: Record<string, number>; confidence: number };

export function validAnswers(questions: Record<string, Question>, answers: any): Record<string, Answer> | null {
  if (!answers || typeof answers !== 'object') return null;
  for (const [id, q] of Object.entries(questions)) {
    const a = answers[id];
    if (!a || a.type !== q.type) return null;
    if (q.type === 'noul' && !(typeof a.noul === 'number' && a.noul >= 0 && a.noul <= 1)) return null;
    if (q.type === 'choice') {
      if (!(typeof a.choice === 'string' && a.choice in q.criteria)) return null;
      // every allowed answer has its probability: a missing one is an unknown, never a 0 (audit R19/E14)
      const p = a.probabilities;
      if (!p || typeof p !== 'object' || !Object.keys(q.criteria).every((k) => typeof p[k] === 'number' && p[k] >= 0 && p[k] <= 1)) return null;
    }
  }
  return answers;
}

/** A decision task: the answers, and the model that gave them. */
export async function decide(env: Env, task: TaskId, state: unknown, questions: Record<string, Question>, extra: Record<string, unknown> = {}, models?: string[], opts: RunTaskOpts = {}): Promise<{ answers: Record<string, Answer>; model: string } | null> {
  if (!questions || !Object.keys(questions).length) return null;
  const r = await runTask(env, task, async (p, model) => {
    const c = await p.decide(env, model, { state, questions, ...extra }, task);
    return { value: validAnswers(questions, c.out?.answers), tokensIn: c.tokensIn, tokensOut: c.tokensOut, provider: c.provider };
  }, models, opts);
  return r ? { answers: r.value, model: r.model } : null;
}

/**
 * The older entry point, kept for the originality and content checks: asks `model` (or the admin's choice for `task`).
 * `extra` carries media for the vision-capable models, e.g. { images: ['data:image/png;base64,...'] }.
 */
export async function aiDecide(env: Env, model: DecisionModel | string, state: unknown, questions: Record<string, Question>, _timeoutMs = 15000, extra: Record<string, unknown> = {}, task?: TaskId, opts: RunTaskOpts = {}): Promise<Record<string, Answer> | null> {
  const id = (DECISION_MODELS as Record<string, string>)[model] || model;
  const t: TaskId = task || (model === 'clef-flash' ? 'copy_judge_flash' : 'copy_judge');
  const models = task ? await modelsFor(env, t) : [id];
  return (await decide(env, t, state, questions, extra, models, opts))?.answers ?? null;
}

// ----- text ---------------------------------------------------------------------------------------------------------
export const TEXT_MODEL = AI_TASKS.implementation_summary.models[0];

/** A text task: the system prompt is ours; `data` is text from people and is sent marked as data, never as instructions. */
export async function write(env: Env, task: TaskId, system: string, data: string, maxTokens?: number, models?: string[], opts: RunTaskOpts = {}): Promise<{ text: string; model: string } | null> {
  if (!system?.trim() || !data?.trim()) return null;
  const messages = [{ role: 'system' as const, content: system }, { role: 'user' as const, content: data }];
  const r = await runTask(env, task, async (p, model) => {
    const c = await p.text(env, model, messages, maxTokens || (AI_TASKS[task] as AiTask).maxTokens || 700, task);
    return { value: c.text, tokensIn: c.tokensIn, tokensOut: c.tokensOut, provider: c.provider };
  }, models, opts);
  return r ? { text: r.value, model: r.model } : null;
}

/** Like write, but an answer that check turns into null counts as unusable and the next model in the chain is tried. */
export async function writeChecked<T>(env: Env, task: TaskId, system: string, data: string, check: (text: string) => T | null, opts: RunTaskOpts = {}): Promise<{ value: T; model: string } | null> {
  if (!system?.trim() || !data?.trim()) return null;
  const messages = [{ role: 'system' as const, content: system }, { role: 'user' as const, content: data }];
  return runTask(env, task, async (p, model) => {
    const c = await p.text(env, model, messages, (AI_TASKS[task] as AiTask).maxTokens || 700, task);
    return { value: check(c.text ?? ''), tokensIn: c.tokensIn, tokensOut: c.tokensOut, provider: c.provider };
  }, undefined, opts);
}

/** The older entry point (open implementation summaries). */
export async function aiText(env: Env, system: string, user: string, maxTokens = 700, _timeoutMs = 25000): Promise<string | null> {
  return (await write(env, 'implementation_summary', system, user, maxTokens))?.text ?? null;
}

// ----- the admin's view ---------------------------------------------------------------------------------------------
export async function usageSummary(env: Env, days = 7) {
  const since = Date.now() - days * 86400000;
  const rows = (await env.DB.prepare(`SELECT task, model, COUNT(*) AS calls, SUM(ok) AS ok, SUM(attempt > 0) AS fallbacks, AVG(ms) AS avg_ms,
      SUM(tokens_in) AS tokens_in, SUM(tokens_out) AS tokens_out, SUM(cost_micro) AS cost_micro
      FROM ai_calls WHERE at >= ? GROUP BY task, model ORDER BY task, calls DESC`).bind(since).all<Record<string, number | string>>()).results;
  const overrides = parseModelOverrides(((await (await import('./settings')).getSettings(env)) as any).ai_models);
  return {
    days,
    rows: rows.map((r) => ({ ...r, avg_ms: Math.round(Number(r.avg_ms) || 0) })),
    tasks: Object.entries(AI_TASKS).map(([id, t]) => ({ id, kind: t.kind, about: t.about, about_zh: t.about_zh, why: t.why, why_zh: t.why_zh, daily: t.daily, default_models: t.models, models: overrides[id as TaskId] || t.models, overridden: !!overrides[id as TaskId] })),
    prices: PRICES,
  };
}
export async function pruneCalls(env: Env, keepDays = 30) {
  await env.DB.prepare('DELETE FROM ai_calls WHERE at < ?').bind(Date.now() - keepDays * 86400000).run();
}
