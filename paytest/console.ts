// The click-through console of the payments test Worker (served at /t/). It only calls the /t/ routes of paytest/index.ts,
// so everything it does goes through the platform's real modules against the Stripe Connect sandbox (USD).
// The page script uses no template literals, so this file can hold it in one raw string.
export const CONSOLE_HTML = String.raw`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>HearthCade Connect Test Console (Sandbox Only)</title>
<style>
  :root { --bg: #f3f4f6; --card: #fff; --sub: #f3f4f6; --text: #111827; --muted: #6b7280; --ok: #047857; --bad: #b91c1c; --warn: #b45309; }
  * { box-sizing: border-box; } body { margin: 0; background: var(--bg); color: var(--text); font: 14px/1.5 system-ui, -apple-system, sans-serif; }
  header { padding: 16px 24px; display: flex; gap: 12px; align-items: center; flex-wrap: wrap; } h1 { font-size: 18px; margin: 0 12px 0 0; } h2 { font-size: 15px; margin: 0 0 10px; }
  main { display: grid; grid-template-columns: repeat(auto-fit, minmax(460px, 1fr)); gap: 16px; padding: 0 24px 24px; }
  section { background: var(--card); border-radius: 16px; padding: 16px; min-width: 0; } section.wide { grid-column: 1 / -1; }
  .row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin: 8px 0; }
  button { border: 0; border-radius: 999px; padding: 6px 14px; background: var(--text); color: #fff; font: inherit; cursor: pointer; } button.soft { background: var(--sub); color: var(--text); } button:disabled { opacity: .5; cursor: wait; }
  select, input, textarea { font: inherit; border: 0; border-radius: 10px; background: var(--sub); padding: 6px 10px; color: var(--text); } textarea { width: 100%; min-height: 60px; font-family: ui-monospace, monospace; font-size: 12px; }
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; } th { text-align: left; color: var(--muted); font-weight: 500; padding: 4px 6px; } td { padding: 4px 6px; vertical-align: top; word-break: break-all; } tr:nth-child(even) td { background: var(--sub); }
  .pill { display: inline-block; border-radius: 999px; padding: 2px 10px; background: var(--sub); font-size: 12px; } .pill.ok { background: #d1fae5; color: var(--ok); } .pill.bad { background: #fee2e2; color: var(--bad); } .pill.warn { background: #fef3c7; color: var(--warn); }
  .muted { color: var(--muted); } .scroll { max-height: 320px; overflow: auto; } pre { margin: 0; background: #111827; color: #e5e7eb; border-radius: 12px; padding: 12px; max-height: 360px; overflow: auto; font-size: 12px; white-space: pre-wrap; word-break: break-all; }
  code { font-family: ui-monospace, monospace; font-size: 12px; } a { color: inherit; }
</style></head><body>
<header><h1>HearthCade Connect Test Console</h1><span class="pill" id="envSandbox">Checking…</span><span class="pill" id="envStripe"></span><span class="pill" id="envSettings"></span><button class="soft" onclick="loadEnv()">Refresh</button></header>
<main>
<section><h2>1. Test accounts</h2>
  <div class="row"><button onclick="mk('buyer')">New buyer</button><button onclick="mk('creator')">New creator</button><button onclick="mk('admin')">New admin</button><span class="muted">Creators receive USD games, 2FA, and a selling account from PAYTEST_ACCOUNTS</span></div>
  <div class="row">Buyer <select id="buyer" onchange="loadBuyer()"></select> Creator <select id="creator" onchange="loadCreator()"></select> Admin <select id="admin"></select></div>
</section>
<section><h2>2. Purchase (direct charge, USD)</h2>
  <div class="row">Game <select id="game"></select> Test card <select id="pm">
    <option value="pm_card_visa">Visa succeeded</option><option value="pm_card_chargeDeclined">Declined</option><option value="pm_card_createDispute">Dispute (fraud)</option>
    <option value="pm_card_createDisputeProductNotReceived">Dispute (not received)</option><option value="pm_card_createDisputeInquiry">Inquiry</option>
    <option value="pm_card_createIssuerFraudRecord">Early fraud warning</option><option value="pm_card_refundFail">Refund fails later</option><option value="pm_card_pendingRefund">Refund pending</option>
    <option value="pm_card_riskLevelElevated">Radar elevated</option></select></div>
  <div class="row"><button onclick="buy(true)">Buy &amp; pay with test card</button><button class="soft" onclick="buy(false)">Create Checkout link only</button><button class="soft" onclick="act('Clear Radar blocklists', 'POST', 'unblock')">Clear blocklists</button></div>
  <div id="checkout" class="muted"></div>
  <h2 style="margin-top:14px">Buyer purchases</h2><div class="scroll"><table id="purchases"></table></div>
</section>
<section><h2>3. Creator selling account &amp; sales</h2>
  <div class="row" id="sellerInfo"></div>
  <div class="row"><button class="soft" onclick="asUser('creator', 'Refresh selling account', 'POST', '/api/billing/seller-account/refresh', {}, loadCreator)">Refresh status</button><button class="soft" onclick="asUser('creator', 'Express Dashboard', 'POST', '/api/billing/seller-account/dashboard', {}, loadCreator)">Open dashboard link</button><button class="soft" onclick="loadCreator()">Reload</button></div>
  <h2>Sales</h2><div class="scroll"><table id="sales"></table></div>
</section>
<section><h2>4. Scheduled jobs</h2>
  <div class="row" id="jobs"></div>
  <div class="row"><button class="soft" onclick="act('Minute cron', 'POST', 'cron', { cron: '* * * * *' })">* * * * *</button><button class="soft" onclick="act('Money cron', 'POST', 'cron', { cron: '*/10 * * * *' })">*/10 * * * *</button><button class="soft" onclick="act('Daily cron', 'POST', 'cron', { cron: '17 3 * * *' })">17 3 * * *</button></div>
</section>
<section><h2>5. Recent Stripe events</h2>
  <div class="row"><button class="soft" onclick="loadEvents()">Refresh</button></div>
  <div class="scroll"><table id="sevents"></table></div>
</section>
<section class="wide"><h2>6. Raw request (as selected test account)</h2>
  <div class="row"><select id="rawWho"><option value="buyer">Buyer</option><option value="creator">Creator</option><option value="admin">Admin</option></select><select id="rawMethod"><option>GET</option><option>POST</option><option>PUT</option><option>DELETE</option></select><input id="rawPath" size="50" value="/api/console/earnings?summary=1"><button onclick="rawCall()">Send</button></div>
  <textarea id="rawBody" placeholder='JSON request body (optional)'></textarea>
  <h2 style="margin-top:14px">Response</h2><pre id="log">Responses appear here.</pre>
</section>
</main>
<script>
var $ = function (id) { return document.getElementById(id); }, v = function (id) { return $(id).value; };
var users = [];
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
function usd(c) { return c == null ? '' : (c < 0 ? '-' : '') + '$' + (Math.abs(c) / 100).toFixed(2); }
function when(t) { return t ? new Date(t).toLocaleString('en-US', { hour12: false }) : ''; }
function log(title, r) { $('log').textContent = '[' + title + '] HTTP ' + r.status + '\n' + (r.json ? JSON.stringify(r.json, null, 2) : r.text); }
async function api(method, path, body, headers) {
  var h = Object.assign(body !== undefined ? { 'content-type': 'application/json' } : {}, headers || {});
  var r = await fetch('/t/' + path, { method: method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
  var text = await r.text(), json = null; try { json = JSON.parse(text); } catch (e) {}
  return { status: r.status, json: json, text: text };
}
async function act(title, method, path, body, then) {
  document.body.style.cursor = 'progress';
  try { var r = await api(method, path, body); log(title, r); if (then) await then(r); return r; }
  catch (e) { $('log').textContent = '[' + title + '] failed: ' + e; }
  finally { document.body.style.cursor = ''; }
}
function asUser(who, title, method, path, body, then) {
  var id = v(who); if (!id) { $('log').textContent = 'Select or create a ' + who + ' first.'; return Promise.resolve(null); }
  return act(title, method, 'as/' + id + path, method === 'GET' || method === 'DELETE' ? undefined : (body || {}), then);
}
function table(id, cols, rows) {
  $(id).innerHTML = '<tr>' + cols.map(function (c) { return '<th>' + esc(c[0]) + '</th>'; }).join('') + '</tr>' + (rows.length ? rows.map(function (r) { return '<tr>' + cols.map(function (c) { return '<td>' + c[1](r) + '</td>'; }).join('') + '</tr>'; }).join('') : '<tr><td colspan="' + cols.length + '" class="muted">None</td></tr>');
}
function pill(text, kind) { return '<span class="pill ' + (kind || '') + '">' + esc(text) + '</span>'; }

async function loadEnv() {
  var r = await api('GET', 'env'), e = r.json || {};
  $('envSandbox').className = 'pill ' + (e.sandbox_only ? 'ok' : 'bad'); $('envSandbox').textContent = e.sandbox_only ? 'Sandbox OK' : 'Blocked: ' + (e.problem || r.text);
  var s = e.stripe || {};
  $('envStripe').className = 'pill ' + (s.key_mode === 'test' && s.livemode === false ? 'ok' : 'bad'); $('envStripe').textContent = 'Stripe ' + (s.key_mode === 'test' && s.livemode === false ? 'test' : 'error') + ' ' + (s.account || '');
  var st = e.settings || {}; $('envSettings').textContent = 'Commission ' + st.platform_fee_percent + '% / open ' + st.platform_fee_open_percent + '% / skill ' + st.skill_fee_percent + '% · USD confirmed: ' + st.usd_prices_confirmed;
  $('jobs').innerHTML = (e.jobs_on_demand || []).map(function (j) { return '<button class="soft" onclick="act(\'Job ' + j + '\', \'POST\', \'job\', { job: \'' + j + '\' })">' + esc(j) + '</button>'; }).join('');
}
async function loadUsers(pick) {
  var r = await api('GET', 'state?users=1'); users = (r.json && r.json.users) || [];
  ['buyer', 'creator', 'admin'].forEach(function (role) {
    var keep = pick && pick.role === role ? pick.id : v(role);
    $(role).innerHTML = users.filter(function (u) { return u.role === role; }).map(function (u) { return '<option value="' + u.id + '">' + esc(u.name) + ' (' + u.id + ')</option>'; }).join('');
    if (keep) $(role).value = keep;
  });
  loadGames();
}
function loadGames() {
  var u = users.filter(function (x) { return x.id === v('creator'); })[0], games = {}; try { games = JSON.parse((u && u.note) || '{}') || {}; } catch (e) {}
  $('game').innerHTML = Object.keys(games).map(function (k) { return '<option value="' + games[k].slug + '">' + esc(games[k].title) + ' ' + usd(games[k].price) + '</option>'; }).join('');
}
async function mk(role) { await act('New ' + role, 'POST', 'user', role === 'creator' ? { role: role, two_factor: true } : { role: role }, async function (r) { if (r.json && r.json.id) { await loadUsers(r.json); if (role === 'buyer') loadBuyer(); if (role === 'creator') loadCreator(); } }); }
async function buy(payNow) {
  if (!v('buyer') || !v('game')) { $('log').textContent = 'Select a buyer and a game first.'; return; }
  var r = await asUser('buyer', 'Checkout', 'POST', '/api/games/' + v('game') + '/buy', { consent: true });
  if (!r || r.status !== 200) return;
  var st = await api('GET', 'state?buyer=' + v('buyer')), order = ((st.json && st.json.orders) || [])[0];
  if (!payNow) { $('checkout').innerHTML = 'Hosted Checkout: <a target="_blank" rel="noopener" href="' + esc(r.json.url) + '">Open in new tab</a>'; return; }
  await act('Pay', 'POST', 'pay', { order: order && order.id, payment_method: v('pm') }, function () { return new Promise(function (ok) { setTimeout(function () { loadBuyer(); loadCreator(); ok(); }, 2500); }); });
}
async function loadBuyer() {
  if (!v('buyer')) return table('purchases', [['', function () { return ''; }]], []);
  var r = await api('GET', 'state?buyer=' + v('buyer')), s = r.json || {};
  var rq = {}; (s.refund_requests || []).forEach(function (x) { rq[x.purchase_id] = x; });
  table('purchases', [['Purchase', function (p) { return '<code>' + p.id + '</code>'; }], ['Amount', function (p) { return usd(p.price_cents) + (p.refunded_cents ? ' (refunded ' + usd(p.refunded_cents) + ')' : ''); }],
    ['Status', function (p) { return pill(p.status, p.status === 'paid' ? 'ok' : 'warn') + (p.dispute_ref ? ' ' + pill('dispute', 'bad') : '') + (rq[p.id] ? ' ' + pill(rq[p.id].status + (rq[p.id].review_reason ? '/' + rq[p.id].review_reason : '')) : ''); }],
    ['Account', function (p) { return '<code>' + esc(p.stripe_account || 'platform') + '</code>'; }],
    ['Actions', function (p) { return '<button class="soft" onclick="asUser(\'buyer\', \'Buyer refund\', \'POST\', \'/api/me/purchases/' + p.id + '/refund\', {}, refreshAll)">Buyer refund</button> <button class="soft" onclick="asUser(\'admin\', \'Admin refund\', \'POST\', \'/api/admin/purchases/' + p.id + '/refund\', {}, refreshAll)">Admin refund</button>'; }]], s.purchases || []);
}
async function loadCreator() {
  loadGames();
  if (!v('creator')) return;
  var r = await api('GET', 'state?creator=' + v('creator')), s = r.json || {}, sl = s.seller || {};
  $('sellerInfo').innerHTML = pill('Account: ' + (sl.stripe_account || 'none'), sl.stripe_account ? 'ok' : 'warn') + ' ' + pill('Country: ' + (sl.stripe_country || '—')) + ' ' + pill('Ready: ' + !!sl.stripe_charges_enabled, sl.stripe_charges_enabled ? 'ok' : 'warn') + ' ' + pill('Locked: ' + (sl.selling_locked_at != null), sl.selling_locked_at != null ? 'bad' : 'ok');
  table('sales', [['Purchase', function (x) { return '<code>' + x.id + '</code>'; }], ['Price', function (x) { return usd(x.price_cents) + (x.presentment_currency ? ' (' + x.presentment_amount + ' ' + String(x.presentment_currency).toUpperCase() + ')' : ''); }], ['Fee', function (x) { return usd(x.fee_cents); }], ['Creator', function (x) { return usd(x.net_cents); }],
    ['Status', function (x) { return pill(x.status, x.status === 'paid' ? 'ok' : 'warn') + (x.dispute_open_at ? ' ' + pill('dispute open', 'bad') : '') + (x.efw_ref ? ' ' + pill('EFW', 'bad') : ''); }]], s.sales || []);
}
async function loadEvents() {
  var r = await api('GET', 'state?events=40'), s = r.json || {};
  table('sevents', [['Type', function (x) { return esc(x.type); }], ['Account', function (x) { return '<code>' + esc(x.stripe_account || 'platform') + '</code>'; }], ['Received', function (x) { return when(x.received_at); }], ['State', function (x) { return x.error ? pill('error: ' + x.error, 'bad') : x.processed_at ? pill('processed', 'ok') : pill('pending', 'warn'); }]], s.stripe_events || []);
}
async function rawCall() { var body; try { body = v('rawBody').trim() ? JSON.parse(v('rawBody')) : {}; } catch (e) { $('log').textContent = 'Invalid JSON'; return; } await asUser(v('rawWho'), v('rawMethod') + ' ' + v('rawPath'), v('rawMethod'), v('rawPath'), body); }
function refreshAll() { return new Promise(function (ok) { setTimeout(function () { loadBuyer(); loadCreator(); ok(); }, 2500); }); }
(async function () {
  await loadEnv(); await loadUsers(); loadBuyer(); loadCreator(); loadEvents();
  if (location.hash.indexOf('#back=') === 0) { $('log').textContent = 'Returned from Stripe Checkout: ' + decodeURIComponent(location.hash.slice(6)); setTimeout(refreshAll, 4000); }
})();
</script></body></html>`;
