// Regression tests for Batch 2B Frontend P0 & Top P1 UX / A11y / Vendor-Copy fixes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);

const {
  dataStateOnError,
  isDataStale,
  parseAdminNumber,
  routeFrameKey,
  safeDecodeHash,
  versionFileCount,
  versionNumber,
} = await import('../web/src/ux-helpers.ts');
const { detectWasmThreads } = await import('../web/src/compat-probe.ts');
const { emptyRequirements, evaluate } = await import('../web/src/compat.ts');

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');

test('A095 A1: useData error on a new path clears stale rows so Fail renders instead of an infinite skeleton', () => {
  const loaded = { data: { projects: ['a'] }, error: null, loading: false, of: '/console/projects?status=all' };
  const nextPath = '/console/projects?status=draft';
  assert.equal(isDataStale(loaded, nextPath), true, 'previous path rows are stale while loading the new filter');

  const failed = dataStateOnError(loaded, nextPath, new Error('500'));
  assert.equal(failed.data, null, 'stale data from the older path is cleared on error');
  assert.equal(failed.loading, false);
  assert.ok(failed.error instanceof Error);
  assert.equal(isDataStale(failed, nextPath), false, 'error always wins over stale');

  // Same-path background reload error preserves existing data
  const samePathErr = dataStateOnError(loaded, loaded.of, new Error('transient'));
  assert.deepEqual(samePathErr.data, loaded.data);
  assert.equal(isDataStale(samePathErr, loaded.of), false);

  for (const file of [
    'web/src/pages/Console.tsx',
    'web/src/pages/Earnings.tsx',
    'web/src/pages/Analytics.tsx',
    'web/src/pages/CreatorStore.tsx',
    'web/src/buyer-inbox.tsx',
    'web/src/pages/Revenue.tsx',
  ]) {
    const src = read(file);
    assert.match(src, /error && \(!(?:\w+\.)?data \|\| (?:\w+\.)?stale\)/, `${file} lets error win over stale`);
  }
});

test('A095 A4: RouteFrame shares one stable key across /console/p/:id/* sub-tabs', () => {
  assert.equal(routeFrameKey('/console/p/p1'), '/console/p/p1');
  assert.equal(routeFrameKey('/console/p/p1/'), '/console/p/p1');
  assert.equal(routeFrameKey('/console/p/p1/selling'), '/console/p/p1');
  assert.equal(routeFrameKey('/console/p/p1/community'), '/console/p/p1');
  assert.equal(routeFrameKey('/console/p/p1/analytics'), '/console/p/p1');
  assert.equal(routeFrameKey('/console/projects/p1'), '/console/p/p1');
  assert.notEqual(routeFrameKey('/console/p/p1'), routeFrameKey('/console/p/p2'));
  assert.equal(routeFrameKey('/console/earnings'), '/console/earnings');
  assert.equal(routeFrameKey('/'), '/');

  const main = read('web/src/main.tsx');
  assert.match(main, /key=\{routeFrameKey\(path\)\}/);
  assert.match(main, /<RouteGuard resetKey=\{path\}>/);
});

test('A095 E1 / DES-23: buy card and key surfaces avoid low-contrast .mute and translucent opacity fades', () => {
  const game = read('web/src/pages/Game.tsx');
  assert.doesNotMatch(game, /className="mute small"/);
  assert.doesNotMatch(game, /opacity:\s*0\.82/);

  const storeTsx = read('web/src/store.tsx');
  assert.doesNotMatch(storeTsx, /opacity:\s*0\.88/);

  const jamUi = read('web/src/jam-ui.tsx');
  assert.doesNotMatch(jamUi, /opacity:\s*0\.(85|9)\b/);

  const storeCss = read('web/src/store.css');
  assert.doesNotMatch(storeCss, /\.pl-gift-received \.pl-gift small\s*\{[^}]*opacity:/);
  assert.match(storeCss, /\.pl-gh > \.buy \.buy-note\s*\{[^}]*color:\s*inherit/);
});

test('FE-23: Project overview versions normalize n/version and avoid rendering "v" or "Files undefined"', () => {
  assert.equal(versionNumber({ n: 2 }), 2);
  assert.equal(versionNumber({ version: 3 }), 3);
  assert.equal(versionNumber({ version: 4, n: 1 }), 4);
  assert.equal(versionNumber({}), null);
  assert.equal(versionNumber(null), null);

  assert.equal(versionFileCount({ files: 5 }), 5);
  assert.equal(versionFileCount({ file_count: 7 }), 7);
  assert.equal(versionFileCount({}), null);

  const proj = read('web/src/pages/Project.tsx');
  assert.doesNotMatch(proj, /`\$\{v\.files\} ·/);
  assert.match(proj, /versionNumber\(/);
  assert.match(proj, /versionFileCount\(/);

  const member = read('web/src/pages/ProjectMember.tsx');
  assert.match(member, /versionNumber\(v\)/);
  assert.match(member, /<StatusBadge status=\{v\.status\}/);
});

test('FE-24: parseAdminNumber rejects empty/whitespace strings while preserving explicit 0', () => {
  assert.equal(parseAdminNumber(''), null);
  assert.equal(parseAdminNumber('   '), null);
  assert.equal(parseAdminNumber(null), null);
  assert.equal(parseAdminNumber(undefined), null);
  assert.equal(parseAdminNumber('abc'), null);
  assert.equal(parseAdminNumber('0'), 0);
  assert.equal(parseAdminNumber(' 0 '), 0);
  assert.equal(parseAdminNumber('14'), 14);
  assert.equal(parseAdminNumber('10.50'), 10.5);

  const admin = read('web/src/pages/Admin.tsx');
  assert.match(admin, /const n = parseAdminNumber\(raw\)/);
  assert.match(admin, /const daysNum = parseAdminNumber\(days\)/);
  assert.match(admin, /const minNum = parseAdminNumber\(min\)/);
});

test('FE-16: 2FA and passkey changes refresh global session and ConfirmHost re-queries /account on open', () => {
  const account = read('web/src/pages/Account.tsx');
  assert.match(account, /api<\{ recovery_codes: string\[\] \}>\('\/account\/2fa\/enable'[\s\S]*refresh\(\)/);
  assert.match(account, /api\('\/account\/2fa\/disable'[\s\S]*refresh\(\)/);
  assert.match(account, /Promise\.all\(\[reload\(\), refresh\(\)\]\)/);

  const confirm = read('web/src/confirm.tsx');
  assert.doesNotMatch(confirm, /if \(!pending \|\| hasPasskey !== null\) return;/);
  assert.match(confirm, /setHasTotp\(typeof a\.two_factor\?\.enabled === 'boolean' \? a\.two_factor\.enabled : null\)/);
});

test('FE-27: Library hide awaits DELETE before refreshing continue list and updates top hero cards', () => {
  const cont = read('web/src/continue.tsx');
  assert.match(cont, /await api\(`\/me\/continue\/\$\{encodeURIComponent\(slug\)\}`, \{ method: 'DELETE' \}\);\s*await onDone\?\.\(\);/);

  const lib = read('web/src/pages/Library.tsx');
  assert.match(lib, /const \[heroList, setHeroList\] = useState/);
  assert.match(lib, /const heroGames = heroList \?\? data!\.games/);
  assert.match(lib, /await loadContinue\(contPage\)/);
});

test('FE-12: Cancel event in jam-ui.tsx is guarded by shared ask() dialog (never native confirm)', () => {
  const jam = read('web/src/jam-ui.tsx');
  assert.match(jam, /import \{ ask \} from '\.\/ask'/);
  assert.match(jam, /const cancel = async \(\) => \{\s*const ok = await ask\(\{/);
  assert.doesNotMatch(jam, /\bwindow\.confirm\b|\bconfirm\(/);
});

test('FE-41: detectWasmThreads detects modern engine support even on non-isolated store pages', () => {
  // Real Node/V8 WebAssembly + Atomics + Worker, simulating a non-crossOriginIsolated store page (SharedArrayBuffer hidden)
  const nonIsolatedChrome = {
    WebAssembly,
    Atomics,
    Worker: function MockWorker() {},
    SharedArrayBuffer: undefined,
    crossOriginIsolated: false,
  };
  assert.equal(detectWasmThreads(nonIsolatedChrome), true);

  // Evaluate compatibility verdict on a wasm-threads game using this detection
  const req = { ...emptyRequirements(), graphics: 'webgl2', features: ['wasm-threads'], input: ['mouse'] };
  const probe = {
    graphics: { canvas: true, webgl: true, webgl2: true, webgpu: false },
    gpu: 'hardware',
    renderer: 'ANGLE',
    features: { 'wasm-threads': detectWasmThreads(nonIsolatedChrome) },
    input: { keyboard: true, mouse: true, touch: false, gamepad: null },
    device: 'desktop',
    browser: { id: 'chrome', name: 'Chrome', version: 130 },
    os: 'windows',
    memory_gb: 8,
    orientation: 'landscape',
  };
  assert.equal(evaluate(req, probe).verdict, 'ok');

  // Missing Atomics / Worker / failed validate => false
  assert.equal(detectWasmThreads({ ...nonIsolatedChrome, Atomics: undefined }), false);
  assert.equal(detectWasmThreads({ ...nonIsolatedChrome, Worker: undefined }), false);
  assert.equal(detectWasmThreads({ ...nonIsolatedChrome, WebAssembly: { validate: () => false } }), false);

  // Isolated page with SharedArrayBuffer + shared Memory => true
  assert.equal(detectWasmThreads({
    WebAssembly,
    Atomics,
    Worker: function MockWorker() {},
    SharedArrayBuffer,
    crossOriginIsolated: true,
  }), true);
});

test('DES-21 & DES-24 & A047 L12.1: CSS protects mobile jam stars, hero h1 descenders, and 320px login buttons', () => {
  const css = read('web/src/store.css');
  // DES-21: single-column mobile voting grid + wrapping vote row
  assert.match(css, /\.pl-grid\.pl-jam-entries\.is-voting\s*\{\s*grid-template-columns:\s*minmax\(0,\s*1fr\);/);
  assert.match(css, /\.pl-vote-row\s*\{[^}]*flex-wrap:\s*wrap/);
  // DES-24: hero h1 line-height >= 1.08 & descender padding
  assert.match(css, /\.pl-stage h1\s*\{[^}]*line-height:\s*1\.08;[^}]*padding-bottom:\s*\.18em;/);
  // A047 L12.1: auth buttons wrap cleanly at <= 480px and tighten padding at <= 380px
  assert.match(css, /@media \(max-width: 480px\)[\s\S]*\.pl-authform \.hc-btn\s*\{[^}]*white-space:\s*normal/);
  assert.match(css, /@media \(max-width: 380px\)[\s\S]*\.pl-authform \.hc-btn--lg\s*\{[^}]*padding:/);
});

test('A047 L9: safeDecodeHash never throws URIError on malformed percent-escapes', () => {
  assert.equal(safeDecodeHash('#cover-image'), 'cover-image');
  assert.equal(safeDecodeHash('#hello%20world'), 'hello world');
  assert.equal(safeDecodeHash('#%'), '%');
  assert.equal(safeDecodeHash('#%E0%A4%A'), '%E0%A4%A');
  assert.equal(safeDecodeHash(''), '');
  assert.match(read('web/src/pages/DocsGuide.tsx'), /safeDecodeHash\(location\.hash\)/);
});

test('W11: Earnings.tsx and locale dicts contain zero payment/payout vendor names (Stripe Connect + USD)', () => {
  const earnings = read('web/src/pages/Earnings.tsx');
  assert.doesNotMatch(earnings, /\b(alipay|avalara|paypal|Wise|Didit|TaxBandits)\b/i);
  assert.doesNotMatch(earnings, /支付宝|支付寶|알리페이|アリペイ/);
  assert.match(earnings, /Your selling account/);
  for (const lang of ['zh-TW', 'ja', 'ko', 'es']) {
    const dict = JSON.parse(read(`web/src/i18n/${lang}.json`));
    assert.ok(!('Receiving CNY to Alipay' in dict), `${lang}.json has no Alipay key`);
    assert.ok('Cancel "{title}"?' in dict, `${lang}.json has Cancel event dialog key`);
  }
});
