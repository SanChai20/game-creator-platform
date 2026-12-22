// The visitor's answer about ad measurement (src/ads.ts): asked only of people who arrive from an ad, changed at any time
// on the Cookie Policy page. Refusing, or taking an earlier yes back, also removes what the account had stored.
import { bad } from '../../env';
import { clientNet, rateLimit } from '../../auth';
import { adChoiceCookie, adsMinAge, adsOn, forgetAdStmts, parseAdClick, readAdChoice, refusesSharing, saveAttribution } from '../../ads';
import { getSettings } from '../../settings';
import { now } from '../../util';
import { createRouter } from './shared';

const api = createRouter();

api.get('/ads/choice', async (c) => {
  c.header('cache-control', 'no-store');
  const s = await getSettings(c.env);
  if (!adsOn(c.env, s)) return c.json({ active: false });
  const u = c.get('user'), mine = readAdChoice(c.req.raw);
  const stored = u ? !!(await c.env.DB.prepare('SELECT 1 FROM ad_attribution WHERE user_id = ?').bind(u.id).first()) : false;
  return c.json({ active: true, choice: refusesSharing(c.req.raw) ? 'no' : stored ? 'yes' : mine?.choice ?? null, min_age: adsMinAge(s) });
});

api.post('/ads/choice', async (c) => {
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  await rateLimit(c.env, 'adchoice:' + clientNet(c.req.raw), 60, 3600);
  const s = await getSettings(c.env), u = c.get('user'), t = now();
  // a refusal is always taken, also while measurement is off: it only ever removes
  if (b.allow !== true || refusesSharing(c.req.raw)) {
    if (u) await c.env.DB.batch(forgetAdStmts(c.env.DB, u.id));
    c.header('set-cookie', adChoiceCookie(c.env, c.req.raw, { choice: 'no' }), { append: true });
    return c.json({ choice: 'no' });
  }
  if (!adsOn(c.env, s)) return c.json({ active: false });
  // an earlier yes in this browser covers a new ad click; a first yes needs the age said with it
  const age = adsMinAge(s), before = readAdChoice(c.req.raw);
  if (b.age_ok !== true && before?.choice !== 'yes') throw bad('Confirm your age before allowing ad measurement.');
  const ad = parseAdClick({ click: b.click, source: b.source, medium: b.medium, campaign: b.campaign, content: b.content, landed: t, consent: t, age }, t);
  if (ad && u && u.role !== 'admin') await saveAttribution(c.env, u.id, ad);
  c.header('set-cookie', adChoiceCookie(c.env, c.req.raw, { choice: 'yes', ad: u ? null : ad }), { append: true });
  return c.json({ choice: 'yes' });
});

export const adRoutes = api;
