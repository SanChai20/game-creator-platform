// Three Doors: a game whose rules live on the server. The page draws and sends the player's choices; server/index.js
// decides what is behind each door and what a run pays. Nothing here can change an outcome or a reward: the page never
// has the layout or the reward table, and the server ignores any score the page could send.
import { run, createLoop } from '@gcp/core.js';

const G = window.GCP;
// The game's own server code, with the player's session attached by the SDK. Opened from disk (no GCP), it cannot run.
async function call(path, body) {
  if (!G) throw new Error('Open the game on the platform: its rules run on the server.');
  const r = await G.server(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `The server answered ${r.status}.`);
  return data;
}

run(async (boot) => {
  const canvas = document.getElementById('view'), ctx = canvas.getContext('2d');
  const view = { w: 0, h: 0 };
  const resize = () => { const d = Math.min(devicePixelRatio || 1, 2); view.w = innerWidth; view.h = innerHeight; canvas.width = view.w * d; canvas.height = view.h * d; ctx.setTransform(d, 0, 0, d, 0, 0); };
  addEventListener('resize', resize); resize();

  // What the page knows: only what the server answered.
  const S = { coins: 0, best: 0, run: null, last: null, paid: null, note: 'Loading…', busy: false, flash: 0, hover: -1 };
  const apply = (a) => { S.coins = a.coins; S.best = a.best ?? S.best; S.run = a.run; if ('last' in a) { S.last = a.last; S.flash = 1; } };

  async function act(fn) {
    if (S.busy) return;
    S.busy = true;
    try { await fn(); } catch (e) { S.note = e.message; } finally { S.busy = false; }
  }
  const newRun = () => act(async () => { apply(await call('run/start')); S.last = null; S.paid = null; S.note = 'Pick a door: 1, 2 or 3.'; });
  const open = (door) => act(async () => {
    const r = S.run;
    if (!r || r.over) return;
    const a = await call('run/pick', { run: r.id, round: r.round, door });
    apply(a);
    S.note = a.last.kind === 'trap' ? 'A trap! You lose a life.' : `${a.last.kind === 'gem' ? 'A gem' : 'Coins'}: +${a.last.points}`;
    if (G) G.score(a.run.score);
    if (a.run.over) {
      // the server paid this run in the same step that ended it, from the run it played: nothing to claim, nothing to lose
      S.paid = a.paid;
      S.note = a.paid === 0 && a.paid_runs_left === 0 ? 'Run over. Today\'s paid runs are used up: this one counts for the board only.' : `Run over. The server paid ${a.paid} coins.`;
      if (G) G.gameOver({ outcome: a.run.lives > 0 ? 'win' : 'lose', score: a.run.score });
    }
  });

  // Input: the doors by tap or click, 1/2/3 or A/S/D, Enter or Space for a new run.
  const doorRects = () => {
    const w = Math.min(160, (view.w - 80) / 3), h = Math.min(240, view.h * 0.45), gap = 20, x0 = (view.w - (w * 3 + gap * 2)) / 2, y = view.h * 0.3;
    return [0, 1, 2].map((i) => ({ x: x0 + i * (w + gap), y, w, h }));
  };
  const hit = (e) => doorRects().findIndex((d) => e.clientX >= d.x && e.clientX <= d.x + d.w && e.clientY >= d.y && e.clientY <= d.y + d.h);
  canvas.addEventListener('pointerdown', (e) => {
    const i = hit(e);
    if (!S.run || S.run.over) newRun(); else if (i >= 0) open(i);
  });
  canvas.addEventListener('pointermove', (e) => { S.hover = hit(e); });
  addEventListener('keydown', (e) => {
    const k = { Digit1: 0, Digit2: 1, Digit3: 2, KeyA: 0, KeyS: 1, KeyD: 2, ArrowLeft: 0, ArrowDown: 1, ArrowRight: 2 }[e.code];
    if (k !== undefined && S.run && !S.run.over) open(k);
    else if (e.code === 'Enter' || e.code === 'Space' || (k !== undefined && (!S.run || S.run.over))) newRun();
  });

  function update(dt, time) {
    S.flash = Math.max(0, S.flash - dt * 1.5);
    ctx.fillStyle = '#14171c'; ctx.fillRect(0, 0, view.w, view.h);
    const safe = (G && G.display && G.display.safe) || { left: 0, top: 0 };
    ctx.textBaseline = 'top'; ctx.fillStyle = '#e8e4da'; ctx.font = '600 18px system-ui, sans-serif';
    const r = S.run;
    ctx.fillText(`Coins ${S.coins}   Best ${S.best}`, Math.max(16, safe.left + 56), Math.max(16, safe.top));
    if (r) ctx.fillText(`Door ${Math.min(r.round + 1, r.rounds)} of ${r.rounds}   Lives ${'♥'.repeat(r.lives)}   Score ${r.score}`, Math.max(16, safe.left + 56), Math.max(16, safe.top) + 28);
    doorRects().forEach((d, i) => {
      const opened = S.last && S.last.door === i && S.flash > 0;
      ctx.fillStyle = opened ? (S.last.kind === 'trap' ? '#8a2f2f' : S.last.kind === 'gem' ? '#3a6f8f' : '#8f7a2f') : S.hover === i ? '#4a4038' : '#3a322b';
      ctx.beginPath(); ctx.roundRect(d.x, d.y, d.w, d.h, 14); ctx.fill();
      ctx.fillStyle = '#d9b26b'; ctx.beginPath(); ctx.arc(d.x + d.w * 0.78, d.y + d.h * 0.55, 6, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#e8e4da'; ctx.font = '700 28px system-ui, sans-serif'; ctx.textAlign = 'center';
      ctx.fillText(opened ? { trap: '✕', gem: '◆', coin: '●' }[S.last.kind] : String(i + 1), d.x + d.w / 2, d.y + 18);
      ctx.textAlign = 'left';
    });
    ctx.font = '16px system-ui, sans-serif'; ctx.textAlign = 'center'; ctx.fillStyle = '#e8e4da';
    ctx.fillText(S.busy ? '…' : S.note, view.w / 2, view.h * 0.3 + Math.min(240, view.h * 0.45) + 24);
    if (!r || r.over) ctx.fillText('Tap, or press Enter, for a new run', view.w / 2, view.h * 0.3 + Math.min(240, view.h * 0.45) + 50);
    ctx.textAlign = 'left';
  }

  if (G) {
    G.test.onCapture(() => canvas);
    G.test.onState(() => ({ run: S.run, coins: S.coins }));
    // The verifier plays a whole run against the real server code: every pick answered, the run ends, it pays once.
    G.test.onPlaythrough(async (t) => {
      const idle = async () => { for (let i = 0; i < 100 && S.busy; i++) await t.wait(50); };   // a request still on its way
      t.step('start a run on the server'); await idle(); await newRun(); t.assert(S.run && S.run.round === 0, `no fresh run: ${S.note}`);
      const before = S.coins;
      t.step('open doors until the run ends');
      for (let i = 0; i < 20 && S.run && !S.run.over; i++) { await t.wait(300); await idle(); await open(i % 3); }
      t.assert(S.run.over, `the run did not end: ${S.note}`);
      t.assert(S.coins === before + S.paid, 'the coins shown are not what the server paid');
      t.step('asking again about the same run pays nothing more');
      const again = await call('run/finish', { run: S.run.id, score: 999999 });
      t.assert(again.paid === S.paid && again.coins === S.coins, 'the same run was paid twice');
    });
  }

  await boot.step(0.6, 'Reaching the server');
  try { apply(await call('wallet')); S.note = 'Tap, or press Enter, to start a run.'; } catch (e) { S.note = e.message; }
  update(0, 0);
  if (G) G.ready();
  boot.done();
  createLoop({ update }).start();
});
