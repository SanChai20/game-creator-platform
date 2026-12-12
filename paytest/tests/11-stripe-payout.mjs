// A real Stripe sandbox payout from the platform's Stripe balance, followed as Stripe itself delivers its payout events
// to the test Worker's webhook (payout.created, payout.paid or payout.failed), and how the platform books it: the
// stripe_payouts row, the journal (stripe_clearing to cash_in_transit) and the cash-in-transit job. Nothing in the Stripe
// account's settings is changed: when Stripe refuses the payout (no bank account, payouts off, too little balance) its
// answer is recorded as not testable.
//   PAYTEST_PAYOUT=po_...   follow a payout made by an earlier run instead of making a new one (Stripe pays a sandbox
//                           payout on its arrival date, which can be days after it is made).
import { t, user, buy, pay, sql, stripe, journalOf, sum, waitFor, sleep, rid, check, note, notTestable, done } from './lib.mjs';

const S = 'Stripe payout';
const MIN = 20000;   // Stripe's own minimum for a GBP payout on this account, as it answered on 2026-12-12 (amount_too_small)
const mask = (s) => String(s || '').replace(/[sr]k_(test|live)_[A-Za-z0-9*]+/g, '[key]').slice(0, 300);
const gbp = (list) => (list || []).find((x) => x.currency === 'gbp')?.amount ?? null;
const acct = await stripe('GET', '/account');
note(S, `account ${acct.id}: payouts_enabled ${acct.payouts_enabled}, schedule ${JSON.stringify(acct.settings?.payouts?.schedule || null)}, debit_negative_balances ${acct.settings?.payouts?.debit_negative_balances}`);
const ext = await t('GET', `stripe/accounts/${acct.id}/external_accounts`);
note(S, `external accounts: ${ext.status === 200 ? JSON.stringify((ext.json?.data || []).map((x) => ({ id: x.id, currency: x.currency, country: x.country, status: x.status, last4: x.last4 }))) : `not readable with this key (${ext.json?.code || ext.status}: ${mask(ext.json?.error)})`}; the account object lists ${acct.external_accounts ? (acct.external_accounts.data || []).length : 'none (field absent)'}`);
const we = await t('GET', 'stripe/webhook_endpoints', undefined);
const ep = (we.json?.data || []).find((x) => String(x.url || '').includes('gcp-staging'));
note(S, `the test Worker's webhook endpoint ${ep ? `listens to payout.created ${ep.enabled_events.includes('payout.created') || ep.enabled_events.includes('*')}, payout.paid ${ep.enabled_events.includes('payout.paid') || ep.enabled_events.includes('*')}, payout.failed ${ep.enabled_events.includes('payout.failed') || ep.enabled_events.includes('*')}` : `not readable (${we.json?.code || we.status})`}`);

let po = null;
if (process.env.PAYTEST_PAYOUT) {
  po = await stripe('GET', '/payouts/' + process.env.PAYTEST_PAYOUT);
  note(S, `following ${po.id} made earlier: ${po.status}, ${po.amount} ${po.currency}, arrival ${new Date((po.arrival_date || 0) * 1000).toISOString()}`);
} else {
  let bal = await stripe('GET', '/balance');
  const before = gbp(bal.available);
  note(S, `balance before: available ${before}p, pending ${gbp(bal.pending)}p`);
  // Stripe's "bypass pending" test card puts a charge straight into the available balance; the sales go through the
  // platform's own buy route and webhook like any other (one buyer each, a creator with £99.99 games)
  const need = Math.max(0, MIN - before + 2000), price = 9999, n = Math.min(6, Math.ceil(need / (price - 300)));
  const cr = await user('creator', { games: Object.fromEntries(Array.from({ length: Math.max(1, n) }, (_, i) => ['P' + i, price])) });
  const paid = [];
  for (let i = 0; i < n; i++) {
    const b = await user('buyer'), x = await buy(b, cr.games['P' + i]);
    const p = x.order ? await pay(x.order, 'pm_card_bypassPending') : { error: x.error };
    paid.push({ order: x.order?.id, paid: p.paid, pi: p.payment_intent, code: p.code || p.error || null });
  }
  const sales = await waitFor(async () => { const r = await sql(`SELECT id, status FROM purchases WHERE order_id IN (${paid.map(() => '?').join(',') || "''"})`, paid.map((x) => x.order)); return r.length === n ? r : null; }, 60000, 2000) || [];
  check(S, `P1 ${n} sale(s) of £99.99 paid with Stripe's bypass-pending test card through the buy route, each recorded as paid`, n === 0 || (paid.every((x) => x.paid) && sales.length === n && sales.every((s) => s.status === 'paid')), { paid: paid.map((x) => x.paid ? 'paid' : x.code), sales: sales.length });
  bal = await stripe('GET', '/balance');
  const avail = gbp(bal.available);
  note(S, `balance after the sales: available ${avail}p (was ${before}p), pending ${gbp(bal.pending)}p`);
  const made = await t('POST', 'stripe/payouts', { amount: MIN, currency: 'gbp', description: 'paytest sandbox payout', metadata: { paytest: '11' } });
  if (made.status !== 200 || !made.json?.id) {
    notTestable(S, `P2 Stripe refused the sandbox payout of ${MIN}p with available ${avail}p: ${made.json?.code || made.status}: ${mask(made.json?.error)}. Nothing in the account's settings was changed.`);
  } else po = made.json;
}

if (po) {
  check(S, `P2 Stripe made the payout: ${po.id}, ${po.amount} gbp, ${po.status}, to ${po.destination || 'the default account'}`, po.object === 'payout' && po.currency === 'gbp' && po.amount >= MIN, { id: po.id, status: po.status, amount: po.amount, method: po.method, arrival: po.arrival_date, destination: po.destination, automatic: po.automatic });
  // follow it at Stripe and in what Stripe delivers to the test Worker (up to 12 minutes; a sandbox payout may only be paid on its arrival date)
  const t0 = Date.now();
  let at = po, evs = [];
  for (;;) {
    at = await stripe('GET', '/payouts/' + po.id);
    evs = await sql("SELECT id, type, received_at, processed_at, error FROM stripe_events WHERE type LIKE 'payout.%' AND received_at > ? ORDER BY received_at", [po.created * 1000 - 60000]);
    const mine = [];
    for (const e of evs) { const se = await stripe('GET', '/events/' + e.id); if (se?.data?.object?.id === po.id) mine.push({ ...e, status: se.data.object.status }); }
    evs = mine;
    if (['paid', 'failed', 'canceled'].includes(at.status) && evs.some((e) => e.type === `payout.${at.status}`) || Date.now() - t0 > 12 * 60000) break;
    await sleep(20000);
  }
  // Stripe sends payout.created, payout.updated and payout.paid in no fixed order, and each is processed a moment after it
  // is stored: read them again until Stripe's own list for this payout has reached the Worker and each is processed
  const listed = ((await stripe('GET', '/events', { limit: 50 })).data || []).filter((e) => e.type?.startsWith('payout.') && e.data?.object?.id === po.id).map((e) => e.id);
  await waitFor(async () => {
    const rows = await sql(`SELECT id, type, received_at, processed_at, error FROM stripe_events WHERE id IN (${listed.map(() => '?').join(',') || "''"})`, listed);
    const known = new Map(evs.map((e) => [e.id, e]));
    evs = rows.map((r) => ({ ...r, status: known.get(r.id)?.status }));
    return rows.length === listed.length && rows.every((r) => r.processed_at || r.error) ? true : null;
  }, 60000, 3000);
  note(S, `Stripe's event list for ${po.id}: ${listed.length} event(s); stored by the test Worker: ${evs.length}`);
  const stripeEvents = (await stripe('GET', '/events', { type: 'payout.' + (at.status === 'failed' ? 'failed' : 'paid'), limit: 10 })).data?.filter((e) => e.data?.object?.id === po.id) || [];
  note(S, `after ${Math.round((Date.now() - t0) / 1000)} s: Stripe has the payout ${at.status} (arrival ${new Date(at.arrival_date * 1000).toISOString().slice(0, 16)}); the test Worker received ${JSON.stringify(evs.map((e) => [e.type, e.processed_at ? 'processed' : 'not processed', e.error]))}; Stripe's own event list has ${stripeEvents.map((e) => e.type).join(', ') || 'no paid/failed event yet'}`);
  const created = evs.find((e) => e.type === 'payout.created');
  if (created) check(S, 'P3 payout.created as Stripe delivered it was received and processed without an error (the platform books nothing for it)', !!created.processed_at && !created.error, created);
  else note(S, 'P3 no payout.created reached the test Worker (the endpoint does not listen to it, or Stripe has not sent it)');
  if (at.status === 'paid') {
    const paidEv = evs.find((e) => e.type === 'payout.paid');
    const row = (await sql('SELECT * FROM stripe_payouts WHERE id = ?', [po.id]))[0], j = await journalOf(po.id);
    check(S, 'P4 payout.paid, delivered by Stripe, is processed: one stripe_payouts row (paid, the amount, the arrival date)', !!paidEv?.processed_at && !paidEv.error && row?.status === 'paid' && row.amount === at.amount && row.arrival_date === at.arrival_date * 1000, { event: paidEv, row });
    check(S, `P5 the journal moves ${at.amount}p from stripe_clearing to cash_in_transit, balanced`, j.length === 2 && sum(j, 'amount') === 0 && j.find((x) => x.account === 'cash_in_transit')?.amount === at.amount && j.find((x) => x.account === 'stripe_clearing')?.amount === -at.amount, j.map((x) => `${x.kind}/${x.account}:${x.amount}`));
    const rc = await t('POST', 'job', { job: 'cash in transit' });
    const row2 = (await sql('SELECT status, alerted_at FROM stripe_payouts WHERE id = ?', [po.id]))[0];
    check(S, 'P6 the cash-in-transit job leaves it in transit (no Wise credit of that amount; not yet three days past its arrival date, so no alert)', rc.status === 200 && row2.status === 'paid' && !row2.alerted_at, { job: rc.json?.result, run_error: rc.json?.run?.last_error, row: row2 });
    const again = await t('POST', 'event', { id: 'evt_paytest_replay_' + rid(10), object: 'event', api_version: '2026-11-18.endive', created: Math.floor(Date.now() / 1000), livemode: false, type: 'payout.paid', data: { object: at } });
    await sleep(3000);
    check(S, 'P7 the same payout.paid again under another event id books nothing more (the entry key is the payout)', again.json?.status === 200 && (await journalOf(po.id)).length === 2 && (await sql('SELECT COUNT(*) AS n FROM stripe_payouts WHERE id = ?', [po.id]))[0].n === 1, again.json);
    notTestable(S, 'P8 the payout landing in the Wise GBP balance and being matched (wise_cash): the Stripe sandbox pays to its own test bank account, never into the Wise sandbox balance, so no balances#update credit follows; the matching is covered with signed events in 05-wise-webhooks M1 to M6');
  } else if (at.status === 'failed') {
    const failEv = evs.find((e) => e.type === 'payout.failed');
    const row = (await sql('SELECT * FROM stripe_payouts WHERE id = ?', [po.id]))[0], j = await journalOf(po.id);
    check(S, 'P4 payout.failed, delivered by Stripe, is processed and kept as failed; nothing stays in cash_in_transit', !!failEv?.processed_at && !failEv.error && row?.status === 'failed' && sum(j.filter((x) => x.account === 'cash_in_transit'), 'amount') === 0, { event: failEv, row, failure: at.failure_code, journal: j.map((x) => `${x.kind}/${x.account}:${x.amount}`) });
  } else {
    notTestable(S, `P4 Stripe had not paid or failed the payout within 12 minutes (status ${at.status}, arrival ${new Date(at.arrival_date * 1000).toISOString().slice(0, 10)}): in the sandbox a payout is paid on its arrival date. Rerun with PAYTEST_PAYOUT=${po.id} after that date to read payout.paid and the books.`);
    const row = (await sql('SELECT * FROM stripe_payouts WHERE id = ?', [po.id]))[0];
    check(S, 'P4b before payout.paid the platform books nothing for the payout (no stripe_payouts row, no journal entry)', !row && (await journalOf(po.id)).length === 0, { row: row || null });
  }
}
done();
