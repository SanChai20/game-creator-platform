// The click-through console of the payments test Worker (served at /t/). It only calls the /t/ routes of paytest/index.ts,
// so everything it does goes through the platform's real modules against the Stripe and Wise sandboxes.
// The page script uses no template literals, so this file can hold it in one raw string.
export const CONSOLE_HTML = String.raw`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>HearthCade 支付测试台（仅沙盒）</title>
<style>
  :root { --bg: #f3f4f6; --card: #fff; --sub: #f3f4f6; --text: #111827; --muted: #6b7280; --ok: #047857; --bad: #b91c1c; --warn: #b45309; }
  * { box-sizing: border-box; } body { margin: 0; background: var(--bg); color: var(--text); font: 14px/1.5 system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; }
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
<header><h1>HearthCade 支付测试台</h1><span class="pill" id="envSandbox">检查环境中…</span><span class="pill" id="envStripe"></span><span class="pill" id="envWise"></span><span class="pill" id="envSettings"></span><button class="soft" onclick="loadEnv()">重新检查</button></header>
<main>
<section><h2>1. 测试账号</h2>
  <div class="row"><button onclick="mk('buyer')">新建买家</button><button onclick="mk('creator')">新建创作者</button><button onclick="mk('admin')">新建管理员</button><span class="muted">创作者自带 4 个上架游戏、已通过的收款资料和两步验证</span></div>
  <div class="row">当前买家 <select id="buyer" onchange="loadBuyer()"></select> 当前创作者 <select id="creator" onchange="loadCreator()"></select> 管理员 <select id="admin"></select></div>
</section>
<section><h2>2. 购买</h2>
  <div class="row">游戏 <select id="game"></select> 测试卡 <select id="pm">
    <option value="pm_card_visa">Visa 成功</option><option value="pm_card_chargeDeclined">被拒绝</option><option value="pm_card_createDispute">成功后被拒付（欺诈）</option>
    <option value="pm_card_createDisputeProductNotReceived">成功后被拒付（未收到商品）</option><option value="pm_card_createDisputeInquiry">成功后发起问询</option>
    <option value="pm_card_createIssuerFraudRecord">成功后欺诈预警 (EFW)</option><option value="pm_card_refundFail">退款会失败的卡</option><option value="pm_card_pendingRefund">退款会挂起的卡</option>
    <option value="pm_card_riskLevelElevated">Radar 风险偏高</option></select></div>
  <div class="row"><button onclick="buy(true)">下单并用测试卡支付</button><button class="soft" onclick="buy(false)">只下单，生成 Stripe 托管结账链接</button><button class="soft" onclick="act('清空 Radar 拦截名单', 'POST', 'unblock')">清空 Radar 拦截名单</button></div>
  <div id="checkout" class="muted"></div>
  <h2 style="margin-top:14px">买家的购买记录</h2><div class="scroll"><table id="purchases"></table></div>
</section>
<section><h2>3. 创作者收益</h2>
  <div class="row" id="balance"></div>
  <div class="row"><button onclick="act('收益立即到期', 'POST', 'mature', { creator: v('creator') }, loadCreator)">让待结算收益立即到期（跳过 14 天）</button><button class="soft" onclick="loadCreator()">刷新</button></div>
  <h2>销售</h2><div class="scroll"><table id="sales"></table></div>
  <h2 style="margin-top:14px">账本</h2><div class="scroll"><table id="ledger"></table></div>
</section>
<section><h2>4. 提现（Wise 沙盒）</h2>
  <div class="row" id="profile"></div>
  <div class="row"><button class="soft" onclick="bind()">绑定收款账户（GBP 测试账号）</button><button class="soft" onclick="approve()">管理员通过审核（身份、银行凭证、首次提现）</button></div>
  <div class="row">金额（便士）<input id="amount" value="10000" size="8"><button onclick="asUser('creator', '申请提现', 'POST', '/api/console/payouts', { amount_pence: Number(v('amount')) }, loadCreator)">申请提现（报价）</button><button onclick="act('运行提现任务', 'POST', 'job', { job: 'payouts' }, loadCreator)">运行提现任务</button></div>
  <div class="scroll"><table id="payouts"></table></div>
</section>
<section><h2>5. 定时任务</h2>
  <div class="row" id="jobs"></div>
  <div class="row"><button class="soft" onclick="act('每分钟 cron', 'POST', 'cron', { cron: '* * * * *' })">每分钟 cron</button><button class="soft" onclick="act('每 10 分钟 cron', 'POST', 'cron', { cron: '*/10 * * * *' })">每 10 分钟 cron</button><button class="soft" onclick="act('每日 cron', 'POST', 'cron', { cron: '17 3 * * *' })">每日 cron</button></div>
  <h2 style="margin-top:14px">总账</h2><div class="row"><button class="soft" onclick="loadBooks()">检查总账是否平衡</button><span id="books"></span></div><div class="scroll"><table id="accounts"></table></div>
</section>
<section><h2>6. 最近事件</h2>
  <div class="row"><button class="soft" onclick="loadEvents()">刷新</button></div>
  <h2>Stripe</h2><div class="scroll"><table id="sevents"></table></div><h2 style="margin-top:14px">Wise</h2><div class="scroll"><table id="wevents"></table></div>
</section>
<section class="wide"><h2>7. 任意请求（以某个测试账号调用平台真实接口）</h2>
  <div class="row"><select id="rawWho"><option value="buyer">当前买家</option><option value="creator">当前创作者</option><option value="admin">管理员</option></select><select id="rawMethod"><option>GET</option><option>POST</option><option>PUT</option><option>DELETE</option></select><input id="rawPath" size="50" value="/api/console/earnings?summary=1"><button onclick="rawCall()">发送</button></div>
  <textarea id="rawBody" placeholder='请求体 JSON（可留空）'></textarea>
  <h2 style="margin-top:14px">结果</h2><pre id="log">这里显示每次操作的返回结果。</pre>
</section>
</main>
<script>
var $ = function (id) { return document.getElementById(id); }, v = function (id) { return $(id).value; };
var users = [], busy = 0;
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
function gbp(p) { return p == null ? '' : (p < 0 ? '-' : '') + '£' + (Math.abs(p) / 100).toFixed(2); }
function when(t) { return t ? new Date(t).toLocaleString('zh-CN', { hour12: false }) : ''; }
function log(title, r) { $('log').textContent = '【' + title + '】 HTTP ' + r.status + '\n' + (r.json ? JSON.stringify(r.json, null, 2) : r.text); }
async function api(method, path, body, headers) {
  var h = Object.assign(body !== undefined ? { 'content-type': 'application/json' } : {}, headers || {});
  var r = await fetch('/t/' + path, { method: method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
  var text = await r.text(), json = null; try { json = JSON.parse(text); } catch (e) {}
  return { status: r.status, json: json, text: text };
}
async function act(title, method, path, body, then) {
  document.body.style.cursor = 'progress';
  try { var r = await api(method, path, body); log(title, r); if (then) await then(r); return r; }
  catch (e) { $('log').textContent = '【' + title + '】失败：' + e; }
  finally { document.body.style.cursor = ''; }
}
function asUser(who, title, method, path, body, then) {
  var id = v(who); if (!id) { $('log').textContent = '请先新建或选择' + (who === 'buyer' ? '买家' : who === 'creator' ? '创作者' : '管理员'); return Promise.resolve(null); }
  return act(title, method, 'as/' + id + path, method === 'GET' || method === 'DELETE' ? undefined : (body || {}), then);
}
function table(id, cols, rows) {
  $(id).innerHTML = '<tr>' + cols.map(function (c) { return '<th>' + esc(c[0]) + '</th>'; }).join('') + '</tr>' + (rows.length ? rows.map(function (r) { return '<tr>' + cols.map(function (c) { return '<td>' + c[1](r) + '</td>'; }).join('') + '</tr>'; }).join('') : '<tr><td colspan="' + cols.length + '" class="muted">暂无</td></tr>');
}
function pill(text, kind) { return '<span class="pill ' + (kind || '') + '">' + esc(text) + '</span>'; }

async function loadEnv() {
  var r = await api('GET', 'env'), e = r.json || {};
  $('envSandbox').className = 'pill ' + (e.sandbox_only ? 'ok' : 'bad'); $('envSandbox').textContent = e.sandbox_only ? '仅沙盒：已确认' : '环境有问题：' + (e.problem || r.text);
  var s = e.stripe || {}, w = e.wise || {};
  $('envStripe').className = 'pill ' + (s.key_mode === 'test' && s.livemode === false ? 'ok' : 'bad'); $('envStripe').textContent = 'Stripe ' + (s.key_mode === 'test' && s.livemode === false ? '测试模式' : '异常') + ' ' + (s.account || '');
  $('envWise').className = 'pill ' + (w.mode === 'sandbox' && w.reachable ? 'ok' : 'bad'); $('envWise').textContent = 'Wise ' + (w.mode === 'sandbox' ? '沙盒' : '异常') + ' profile ' + (w.profile || '') + (w.balances ? '，GBP ' + ((w.balances.filter(function (b) { return b.currency === 'GBP'; })[0] || {}).amount || 0) : '');
  var st = e.settings || {}; $('envSettings').textContent = '抽成 ' + st.platform_fee_percent + '%，结算期 ' + st.earnings_hold_days + ' 天，最低提现 ' + gbp(st.payout_min_cents);
  $('jobs').innerHTML = (e.jobs_on_demand || []).map(function (j) { return '<button class="soft" onclick="act(\'任务 ' + j + '\', \'POST\', \'job\', { job: \'' + j + '\' })">' + esc(j) + '</button>'; }).join('');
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
  $('game').innerHTML = Object.keys(games).map(function (k) { return '<option value="' + games[k].slug + '">' + esc(games[k].title) + ' ' + gbp(games[k].price) + '</option>'; }).join('');
}
async function mk(role) { await act('新建' + role, 'POST', 'user', role === 'creator' ? { role: role, two_factor: true } : { role: role }, async function (r) { if (r.json && r.json.id) { await loadUsers(r.json); if (role === 'buyer') loadBuyer(); if (role === 'creator') loadCreator(); } }); }
async function buy(payNow) {
  if (!v('buyer') || !v('game')) { $('log').textContent = '请先选择买家和游戏'; return; }
  var r = await asUser('buyer', '下单', 'POST', '/api/games/' + v('game') + '/buy', { consent: true });
  if (!r || r.status !== 200) return;
  var st = await api('GET', 'state?buyer=' + v('buyer')), order = ((st.json && st.json.orders) || [])[0];
  if (!payNow) { $('checkout').innerHTML = '托管结账页：<a target="_blank" rel="noopener" href="' + esc(r.json.url) + '">在新标签页打开 Stripe Checkout</a>（卡号 4242 4242 4242 4242，3DS 测试卡 4000 0027 6000 3184）'; return; }
  await act('支付', 'POST', 'pay', { order: order && order.id, payment_method: v('pm') }, function () { return new Promise(function (ok) { setTimeout(function () { loadBuyer(); loadCreator(); ok(); }, 2500); }); });
}
async function loadBuyer() {
  if (!v('buyer')) return table('purchases', [['', function () { return ''; }]], []);
  var r = await api('GET', 'state?buyer=' + v('buyer')), s = r.json || {};
  var rq = {}; (s.refund_requests || []).forEach(function (x) { rq[x.purchase_id] = x; });
  table('purchases', [['购买', function (p) { return '<code>' + p.id + '</code>'; }], ['金额', function (p) { return gbp(p.price_cents) + (p.refunded_cents ? '（已退 ' + gbp(p.refunded_cents) + '）' : ''); }],
    ['状态', function (p) { return pill(p.status, p.status === 'paid' ? 'ok' : 'warn') + (p.dispute_ref ? ' ' + pill('拒付/问询', 'bad') : '') + (rq[p.id] ? ' ' + pill('退款申请：' + rq[p.id].status + (rq[p.id].review_reason ? '/' + rq[p.id].review_reason : '')) : ''); }],
    ['时间', function (p) { return when(p.created_at); }],
    ['操作', function (p) { return '<button class="soft" onclick="asUser(\'buyer\', \'买家申请退款\', \'POST\', \'/api/me/purchases/' + p.id + '/refund\', {}, refreshAll)">买家申请退款</button> <button class="soft" onclick="asUser(\'admin\', \'管理员退款\', \'POST\', \'/api/admin/purchases/' + p.id + '/refund\', {}, refreshAll)">管理员退款</button> <button class="soft" onclick="act(\'这笔购买的账本和分录\', \'GET\', \'state?purchase=' + p.id + '\')">账本</button>'; }]], s.purchases || []);
}
async function loadCreator() {
  loadGames();
  if (!v('creator')) return;
  var r = await api('GET', 'state?creator=' + v('creator')), s = r.json || {}, b = s.balance || {}, w = s.withdrawable || {}, p = s.profile || {};
  $('balance').innerHTML = [['总额', b.total], ['可用', b.available], ['结算期内', b.pending], ['冻结', b.held], ['提现中', b.reserved], ['新创作者保留', w.reserve], ['现在可提', w.available]].map(function (x) { return pill(x[0] + ' ' + gbp(x[1] || 0)); }).join(' ');
  $('profile').innerHTML = p.user_id ? pill('收款资料：' + p.eligibility, p.eligibility === 'approved' ? 'ok' : 'warn') + ' ' + pill('收款账户：' + (p.recipient_summary || '未绑定') + (p.verification_status ? '，核验 ' + p.verification_status : ''), p.verification_status === 'passed' || p.verification_status === 'fallback_passed' ? 'ok' : 'warn') + ' ' + pill('身份核验 ' + (p.tier2_status || 'none')) + ' ' + pill('首次提现审核 ' + (p.first_payout_reviewed_at ? '已通过' : '未通过')) : pill('没有收款资料', 'warn');
  table('sales', [['购买', function (x) { return '<code>' + x.id + '</code>'; }], ['售价', function (x) { return gbp(x.price_cents) + (x.presentment_currency ? '（买家付 ' + (x.presentment_amount / 100).toFixed(2) + ' ' + String(x.presentment_currency).toUpperCase() + '）' : ''); }], ['抽成', function (x) { return gbp(x.fee_cents); }], ['创作者所得', function (x) { return gbp(x.net_cents); }], ['Stripe 手续费', function (x) { return gbp(x.processing_cents); }],
    ['状态', function (x) { return pill(x.status, x.status === 'paid' ? 'ok' : 'warn') + (x.dispute_open_at ? ' ' + pill('拒付处理中', 'bad') : '') + (x.efw_ref ? ' ' + pill('欺诈预警', 'bad') : '') + (x.risk_hold ? ' ' + pill('风控冻结', 'warn') : '') + (x.settlement_issue ? ' ' + pill('结算问题', 'warn') : ''); }]], s.sales || []);
  table('ledger', [['类型', function (x) { return esc(x.kind); }], ['金额', function (x) { return gbp(x.amount_cents); }], ['可用时间', function (x) { return when(x.available_at) + (x.evidence_hold ? ' ' + pill('冻结', 'warn') : ''); }], ['关联', function (x) { return '<code>' + esc(x.ref) + '</code>'; }], ['备注', function (x) { return esc(x.note); }]], s.ledger || []);
  var sims = ['processing', 'funds_converted', 'outgoing_payment_sent', 'bounced_back', 'funds_refunded'];
  table('payouts', [['提现', function (x) { return '<code>' + x.id + '</code>'; }], ['金额', function (x) { return gbp(x.amount_pence) + (x.withholding_pence ? '（预扣 ' + gbp(x.withholding_pence) + '）' : ''); }],
    ['状态', function (x) { return pill(x.status, x.status === 'sent' || x.status === 'delivered' ? 'ok' : x.status === 'held' || x.status === 'unknown' ? 'warn' : '') + (x.hold_reason ? ' ' + esc(x.hold_reason) : '') + (x.wise_transfer_id ? '<br>Wise 转账 ' + x.wise_transfer_id + '：' + esc(x.wise_status || '') : '') + (x.note ? '<br>' + esc(x.note) : ''); }],
    ['操作', function (x) {
      var b = [];
      if (x.status === 'quoted' || x.status === 'reauth') b.push('<button onclick="asUser(\'creator\', \'授权提现\', \'POST\', \'/api/console/payouts/' + x.id + '/authorize\', {}, loadCreator)">授权</button>');
      if (!x.wise_transfer_id && ['quoted', 'reauth', 'authorized', 'held'].indexOf(x.status) >= 0) b.push('<button class="soft" onclick="asUser(\'creator\', \'取消提现\', \'POST\', \'/api/console/payouts/' + x.id + '/cancel\', {}, loadCreator)">取消</button>');
      if (x.wise_transfer_id && ['funding', 'unknown', 'sent', 'delivered'].indexOf(x.status) >= 0) sims.forEach(function (st) { b.push('<button class="soft" onclick="act(\'Wise 模拟 ' + st + '\', \'GET\', \'wise/v1/simulation/transfers/' + x.wise_transfer_id + '/' + st + '\', undefined, function () { return new Promise(function (ok) { setTimeout(function () { loadCreator(); ok(); }, 6000); }); })">' + st + '</button>'); });
      if (x.status === 'sent') b.push('<button class="soft" onclick="asUser(\'creator\', \'确认到账\', \'POST\', \'/api/console/payouts/' + x.id + '/received\', {}, loadCreator)">确认到账</button>');
      return b.join(' ');
    }]], s.payouts || []);
}
async function bind() { await asUser('creator', '绑定收款账户', 'PUT', '/api/console/payout-recipient', { type: 'sort_code', details: { legalType: 'PRIVATE', sortCode: '231470', accountNumber: '28821822' } }, loadCreator); }
async function approve() {
  if (!v('admin')) { await mk('admin'); }
  var c = v('creator'); if (!c) return;
  await asUser('admin', '身份核验通过', 'POST', '/api/admin/payouts/profiles/' + c + '/checks', { tier2: { status: 'approved', ref: 'paytest console' } });
  await asUser('admin', '银行凭证与首次提现审核', 'POST', '/api/admin/payouts/profiles/' + c + '/checks', { fallback_doc: true, first_payout: true }, loadCreator);
}
async function loadEvents() {
  var r = await api('GET', 'state?events=40'), s = r.json || {};
  table('sevents', [['类型', function (x) { return esc(x.type); }], ['收到', function (x) { return when(x.received_at); }], ['处理', function (x) { return x.error ? pill('出错：' + x.error, 'bad') : x.processed_at ? pill('已处理', 'ok') : pill('等待', 'warn'); }]], s.stripe_events || []);
  table('wevents', [['类型', function (x) { return esc(x.event_type); }], ['转账', function (x) { return esc(x.transfer_id); }], ['状态', function (x) { return esc(x.state) + (x.refund_amount != null ? ' 退回 ' + x.refund_amount + ' ' + esc(x.refund_currency) : ''); }], ['收到', function (x) { return when(x.received_at); }], ['处理', function (x) { return x.processed_at ? pill('已处理', 'ok') : pill('等待', 'warn'); }]], s.wise_events || []);
}
async function loadBooks() {
  var r = await api('GET', 'state?books=1'), s = r.json || {};
  $('books').innerHTML = pill('全部分录合计 ' + s.journal_total + (s.journal_total === 0 ? '（平衡）' : '（不平衡）'), s.journal_total === 0 ? 'ok' : 'bad') + ' ' + pill('不平衡的分录 ' + ((s.unbalanced_entries || []).length), (s.unbalanced_entries || []).length ? 'bad' : 'ok');
  table('accounts', [['科目', function (x) { return esc(x.account); }], ['余额（便士）', function (x) { return x.amount; }], ['分录数', function (x) { return x.n; }]], s.accounts || []);
}
async function rawCall() { var body; try { body = v('rawBody').trim() ? JSON.parse(v('rawBody')) : {}; } catch (e) { $('log').textContent = '请求体不是合法 JSON'; return; } await asUser(v('rawWho'), v('rawMethod') + ' ' + v('rawPath'), v('rawMethod'), v('rawPath'), body); }
function refreshAll() { return new Promise(function (ok) { setTimeout(function () { loadBuyer(); loadCreator(); ok(); }, 2500); }); }
(async function () {
  await loadEnv(); await loadUsers(); loadBuyer(); loadCreator(); loadEvents();
  if (location.hash.indexOf('#back=') === 0) { $('log').textContent = '已从 Stripe Checkout 返回：' + decodeURIComponent(location.hash.slice(6)) + '\n几秒后刷新购买记录。'; setTimeout(refreshAll, 4000); }
})();
</script></body></html>`;
