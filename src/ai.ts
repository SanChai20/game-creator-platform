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

// ----- prices (USD per million tokens, from the Workers AI pricing page, checked 2026-12-12) ------------------------
export const PRICES: Record<string, { in: number; out: number }> = {
  '@cf/cloudflare/clef': { in: 0.24, out: 0 },
  '@cf/cloudflare/clef-flash': { in: 0.038, out: 0 },
  '@cf/cloudflare/clef-omni': { in: 0.15, out: 0 },
  '@cf/google/gemma-4-26b-a4b-it': { in: 0.10, out: 0.30 },
  '@cf/zai-org/glm-4.7-flash': { in: 0.06, out: 0.40 },
  '@cf/openai/gpt-oss-20b': { in: 0.20, out: 0.30 },
  '@cf/openai/gpt-oss-120b': { in: 0.35, out: 0.75 },
  '@cf/qwen/qwen3.8-27b': { in: 0.45, out: 3.20 },
  '@cf/ibm-granite/granite-4.0-h-micro': { in: 0.017, out: 0.112 },
  '@cf/meta/m2m100-1.2b': { in: 0.342, out: 0.342 },
  '@cf/meta/llama-guard-3-8b': { in: 0.484, out: 0.03 },
  '@cf/deepseek-ai/deepseek-v4.1-flash-1017': { in: 0.30, out: 1.20 },
};
/** Millionths of a dollar for one call (0 for a model with no known price). */
export const costMicro = (model: string, tin: number, tout: number) => {
  const p = PRICES[model];
  return p ? Math.round((tin * p.in + tout * p.out)) : 0;   // tokens × $/M = micro-dollars
};

// ----- tasks --------------------------------------------------------------------------------------------------------
export type TaskKind = 'decide' | 'text';
export interface AiTask { kind: TaskKind; models: string[]; timeoutMs: number; maxTokens?: number; daily: number; about: string }

export const AI_TASKS = {
  // already on the platform
  implementation_summary: { kind: 'text', models: ['@cf/openai/gpt-oss-20b', '@cf/google/gemma-4-26b-a4b-it'], timeoutMs: 25000, maxTokens: 1600, daily: 2000, about: 'Plain-language summary of an open implementation' },
  copy_judge_flash: { kind: 'decide', models: ['@cf/cloudflare/clef-flash'], timeoutMs: 15000, daily: 5000, about: 'First look at a close pair of games (copy or not)' },
  copy_judge: { kind: 'decide', models: ['@cf/cloudflare/clef'], timeoutMs: 15000, daily: 5000, about: 'Final copy judgement for a close pair of games' },
  content_review: { kind: 'decide', models: ['@cf/cloudflare/clef'], timeoutMs: 20000, daily: 5000, about: 'Content review of a verified version' },
  content_cover: { kind: 'decide', models: ['@cf/cloudflare/clef'], timeoutMs: 20000, daily: 5000, about: 'Content review of a new cover' },
  // work that people did by hand: the AI orders the queue and writes drafts; a person still decides and sends
  support_triage: { kind: 'decide', models: ['@cf/cloudflare/clef-flash', '@cf/cloudflare/clef'], timeoutMs: 12000, daily: 5000, about: 'Sorts a new support request: topic, urgency, needs a person' },
  support_draft: { kind: 'text', models: ['@cf/google/gemma-4-26b-a4b-it', '@cf/zai-org/glm-4.7-flash'], timeoutMs: 30000, maxTokens: 900, daily: 2000, about: 'Drafts a support reply for an admin to edit and send' },
  report_triage: { kind: 'decide', models: ['@cf/cloudflare/clef-flash', '@cf/cloudflare/clef'], timeoutMs: 12000, daily: 5000, about: 'Rates a player or game report: likely breaks the rules, how serious' },
  translate: { kind: 'text', models: ['@cf/google/gemma-4-26b-a4b-it', '@cf/zai-org/glm-4.7-flash'], timeoutMs: 25000, maxTokens: 1800, daily: 3000, about: 'Translates a support request or report for the admin' },
} satisfies Record<string, AiTask>;
export type TaskId = keyof typeof AI_TASKS;
export const isTask = (v: unknown): v is TaskId => typeof v === 'string' && Object.prototype.hasOwnProperty.call(AI_TASKS, v);

const MODEL_ID = /^@?[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*){1,3}$/i;
/** The admin's model choices (setting ai_models): one "task=model,model" per line or separated by ";". Bad lines are skipped. */
export function parseModelOverrides(raw: unknown): Partial<Record<TaskId, string[]>> {
  const out: Partial<Record<TaskId, string[]>> = {};
  for (const line of String(raw ?? '').split(/[\n;]+/)) {
    const m = line.trim().match(/^([a-z_]+)\s*[=:]\s*(.+)$/i);
    if (!m || !isTask(m[1])) continue;
    const models = m[2].split(/[,\s]+/).map((x) => x.trim()).filter((x) => MODEL_ID.test(x) && providerOf(x)).slice(0, 4);
    if (models.length) out[m[1]] = models;
  }
  return out;
}

/** The models a task tries, in order: the admin's choice when there is one, else the task's own list. */
export async function modelsFor(env: Env, task: TaskId): Promise<string[]> {
  const { getSettings } = await import('./settings');
  const s = await getSettings(env).catch(() => null);
  return parseModelOverrides((s as any)?.ai_models)[task] || [...AI_TASKS[task].models];
}

// ----- providers ----------------------------------------------------------------------------------------------------
export interface CallResult { out: any; tokensIn: number; tokensOut: number }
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

const workersAi: Provider = {
  id: 'workers-ai',
  matches: (m) => m.startsWith('@cf/') || m.startsWith('@hf/'),
  available: (env) => !!env.AI && env.DEPLOY_DRIVER !== 'local',
  // every call goes through the HearthCade AI Gateway when AI_GATEWAY_ID names one (src/ai-gateway.ts)
  async decide(env, model, input, task) {
    // the decision models take their short name in the body ("clef", "clef-flash", "clef-omni")
    const out = await runAi(env, model, { model: model.split('/').pop(), ...input }, { app: 'platform', task: task || '' });
    return { out, ...usageOf(out) };
  },
  async text(env, model, messages, maxTokens, task) {
    const req: Record<string, unknown> = { messages, max_tokens: maxTokens };
    if (/gpt-oss/.test(model)) req.reasoning = { effort: 'low' };
    else req.chat_template_kwargs = { enable_thinking: false };
    const out = await runAi(env, model, req, { app: 'platform', task: task || '' });
    return { out, text: textOf(out), ...usageOf(out) };
  },
};
/** Every provider the layer can route to, by model id prefix. Add one here to use another provider's models. */
export const PROVIDERS: Provider[] = [workersAi];
export const providerOf = (model: string) => PROVIDERS.find((p) => p.matches(model)) || null;

// ----- logging and the daily cap -----------------------------------------------------------------------------------
const day = (at = Date.now()) => new Date(at).toISOString().slice(0, 10);
async function logCall(env: Env, r: { task: string; model: string; provider: string; attempt: number; ok: boolean; ms: number; tokensIn: number; tokensOut: number; error?: string }) {
  await env.DB.prepare('INSERT INTO ai_calls (at, task, model, provider, attempt, ok, ms, tokens_in, tokens_out, cost_micro, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(Date.now(), r.task, r.model, r.provider, r.attempt, r.ok ? 1 : 0, Math.round(r.ms), r.tokensIn, r.tokensOut, costMicro(r.model, r.tokensIn, r.tokensOut), r.error ? r.error.slice(0, 300) : null).run().catch(() => {});
}
/** Counts one call of a task against its daily cap; false when the cap is reached. */
async function takeBudget(env: Env, task: TaskId): Promise<boolean> {
  const purpose = 'task:' + task, cap = AI_TASKS[task].daily;
  const r = await env.DB.prepare(`INSERT INTO ai_usage (day, purpose, calls) VALUES (?1, ?2, 1)
      ON CONFLICT(day, purpose) DO UPDATE SET calls = calls + 1 WHERE calls < ?3`).bind(day(), purpose, cap).run()
    .catch((e) => { console.error('ai budget could not be counted, no call made', task, String((e as Error)?.message || e).slice(0, 200)); return null; });
  // a budget that cannot be counted is not a budget: no call (audit R19/E14)
  return !!r?.meta?.changes;
}
const busy = (msg: string) => /capacity|rate.?limit|too many|\b3040\b|\b429\b|overloaded|busy|timed out|timeout/i.test(msg);
const race = <T>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<never>((_, no) => setTimeout(() => no(new Error('timed out')), ms))]);

/** Runs one task through its models in order; null when AI is off, the cap is reached or no model gave a usable answer. */
async function runTask<T>(env: Env, task: TaskId, attempt: (p: Provider, model: string) => Promise<{ value: T | null; tokensIn: number; tokensOut: number }>, models?: string[]): Promise<{ value: T; model: string } | null> {
  if (!env.DB) return null;
  const list = models || await modelsFor(env, task);
  if (!list.some((m) => providerOf(m)?.available(env))) return null;
  if (!(await takeBudget(env, task))) { console.warn('ai task over its daily cap', task); return null; }
  for (let i = 0; i < list.length; i++) {
    const model = list[i], p = providerOf(model);
    if (!p || !p.available(env)) continue;
    const t0 = Date.now();
    try {
      const r = await race(attempt(p, model), AI_TASKS[task].timeoutMs);
      await logCall(env, { task, model, provider: p.id, attempt: i, ok: r.value !== null, ms: Date.now() - t0, tokensIn: r.tokensIn, tokensOut: r.tokensOut, error: r.value === null ? 'unusable answer' : undefined });
      if (r.value !== null) return { value: r.value, model };
    } catch (e) {
      const msg = String((e as Error)?.message || e);
      await logCall(env, { task, model, provider: p.id, attempt: i, ok: false, ms: Date.now() - t0, tokensIn: 0, tokensOut: 0, error: msg });
      if (!busy(msg)) console.error('ai call failed', task, model, msg.slice(0, 200));
    }
  }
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
export async function decide(env: Env, task: TaskId, state: unknown, questions: Record<string, Question>, extra: Record<string, unknown> = {}, models?: string[]): Promise<{ answers: Record<string, Answer>; model: string } | null> {
  const r = await runTask(env, task, async (p, model) => {
    const c = await p.decide(env, model, { state, questions, ...extra }, task);
    return { value: validAnswers(questions, c.out?.answers), tokensIn: c.tokensIn, tokensOut: c.tokensOut };
  }, models);
  return r ? { answers: r.value, model: r.model } : null;
}

/**
 * The older entry point, kept for the originality and content checks: asks `model` (or the admin's choice for `task`).
 * `extra` carries media for the vision-capable models, e.g. { images: ['data:image/png;base64,...'] }.
 */
export async function aiDecide(env: Env, model: DecisionModel | string, state: unknown, questions: Record<string, Question>, _timeoutMs = 15000, extra: Record<string, unknown> = {}, task?: TaskId): Promise<Record<string, Answer> | null> {
  const id = (DECISION_MODELS as Record<string, string>)[model] || model;
  const t: TaskId = task || (model === 'clef-flash' ? 'copy_judge_flash' : 'copy_judge');
  const models = task ? await modelsFor(env, t) : [id];
  return (await decide(env, t, state, questions, extra, models))?.answers ?? null;
}

// ----- text ---------------------------------------------------------------------------------------------------------
export const TEXT_MODEL = AI_TASKS.implementation_summary.models[0];

/** A text task: the system prompt is ours; `data` is text from people and is sent marked as data, never as instructions. */
export async function write(env: Env, task: TaskId, system: string, data: string, maxTokens?: number): Promise<{ text: string; model: string } | null> {
  const messages = [{ role: 'system' as const, content: system }, { role: 'user' as const, content: data }];
  const r = await runTask(env, task, async (p, model) => {
    const c = await p.text(env, model, messages, maxTokens || (AI_TASKS[task] as AiTask).maxTokens || 700, task);
    return { value: c.text, tokensIn: c.tokensIn, tokensOut: c.tokensOut };
  });
  return r ? { text: r.value, model: r.model } : null;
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
    tasks: Object.entries(AI_TASKS).map(([id, t]) => ({ id, kind: t.kind, about: t.about, daily: t.daily, default_models: t.models, models: overrides[id as TaskId] || t.models, overridden: !!overrides[id as TaskId] })),
    prices: PRICES,
  };
}
export async function pruneCalls(env: Env, keepDays = 30) {
  await env.DB.prepare('DELETE FROM ai_calls WHERE at < ?').bind(Date.now() - keepDays * 86400000).run();
}
