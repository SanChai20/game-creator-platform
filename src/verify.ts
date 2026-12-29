import puppeteer from '@cloudflare/puppeteer';
import type { Env } from './env';
import { getSettings } from './settings';
import { b64, unb64 } from './util';
import { launchWithRetry } from './browser-limit';
import type {} from './sandbox/stage';

/** Valid 1x1 dark PNG returned by the Sandbox zero-billing mock verifier (zero Browser Rendering charges). */
const SANDBOX_MOCK_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
// @ts-ignore plain JS module shared with the Node test harness
import { applyDeviceResults, verifyDevices, verifyPage } from './verify-core.js';

/** shot: the version's screenshot. frames: small JPEGs taken while the game was played, for the content review. */
export interface VerifyOutcome { report: Record<string, any>; shot: Uint8Array | null; frames: Uint8Array[] }

/** Opens the deployed preview in a real browser and runs the playability check. */
/** guestUrl: the game with a second verifier's play token, for the guest page of the two-player check.
 *  device: the version's orientation for the device pass (and its listed devices, for the record: every game must pass
 *  on phones and tablets, whatever it lists).
 *  live: the game is live (players have it); only then does a failed capture check fail the version. */
/** wasm: the build starts an engine's WebAssembly (manifest.engine.usesWasm), which gets verify_wasm_ready_timeout_s to start. */
export interface DeviceTarget { devices: string[]; orientation: string; wasm?: boolean }
export async function browserVerify(env: Env & { VERIFIER_URL?: string }, url: string, usesWebGPU: boolean, platformOrigin = '', guestUrl = '', device: DeviceTarget = { devices: ['desktop', 'tablet', 'mobile'], orientation: 'any' }, live = true): Promise<VerifyOutcome> {
  const s = await getSettings(env);
  const profiles = String(s.verify_devices || '').split(',').map((x) => x.trim()).filter(Boolean);
  const readyS = device.wasm ? Math.max(s.verify_ready_timeout_s, Number(s.verify_wasm_ready_timeout_s) || 0) : s.verify_ready_timeout_s;
  const opts = { readyTimeoutS: readyS, minFrames: s.verify_min_frames, observeS: s.verify_observe_s, playthroughS: Math.min(45, Math.max(3, s.verify_playthrough_s)), captureRequired: s.verify_capture_required !== false && live, playability: s.verify_playability_required !== false, botPlayS: Math.min(180, Math.max(5, s.verify_bot_play_s)), usesWebGPU, platformOrigin, guestUrl, devices: { profiles, ...device } };
  if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') {
    const mockDevices = profiles.map((id) => ({ id, ok: true, detail: 'sandbox mock' }));
    return {
      report: {
        ok: true,
        browser: 'sandbox-mock',
        summary: 'Sandbox mock verification passed (Cloudflare Browser Rendering disabled in sandbox).',
        checks: [
          { id: 'deployed', ok: true, label: 'The deployed game responds', detail: 'sandbox mock' },
          { id: 'boots', ok: true, label: 'Game boots and signals ready', detail: 'sandbox mock' },
          { id: 'picture', ok: true, label: 'Renders visible frames', detail: 'sandbox mock' },
          { id: 'files', ok: true, label: 'All bundle files load cleanly', detail: 'sandbox mock' },
          { id: 'conduct', ok: true, label: 'No disallowed runtime conduct', detail: 'sandbox mock' },
          { id: 'clean', ok: true, label: 'No uncaught errors', detail: 'sandbox mock' },
          { id: 'capture', ok: true, label: 'Frame capture responds', detail: 'sandbox mock' },
          { id: 'bot_play', ok: true, label: 'Survives automated input', detail: 'sandbox mock' },
          { id: 'input_handled', ok: true, label: 'Reacts to player input', detail: 'sandbox mock' },
          ...(s.content_check ? [{ id: 'content', ok: true, label: 'Safe for players', detail: 'sandbox mock' }] : []),
        ],
        devices: mockDevices,
        errors: [],
        notes: ['Sandbox zero-billing mock verifier (no Cloudflare Browser Rendering session launched).'],
      },
      shot: unb64(SANDBOX_MOCK_PNG_B64),
      frames: [],
    };
  }
  if (env.VERIFIER_URL) { // local development: a Playwright process runs the same check
    const r = await fetch(env.VERIFIER_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url, opts }) });
    if (!r.ok) return { report: { ok: false, browser: 'unavailable', summary: `Local verifier error ${r.status}`, checks: [], errors: [] }, shot: null, frames: [] };
    const j = await r.json<{ report: Record<string, any>; shot: string | null; frames?: string[] }>();
    return { report: { ...j.report, browser: 'local-playwright' }, shot: j.shot ? unb64(j.shot) : null, frames: (j.frames || []).map(unb64) };
  }
  if (!env.BROWSER) return { report: { ok: false, browser: 'unavailable', summary: 'No verification browser is configured on this deployment.', checks: [], errors: [] }, shot: null, frames: [] };
  let browser: Awaited<ReturnType<typeof puppeteer.launch>> | null = null;
  try {
    browser = await launchWithRetry(() => puppeteer.launch(env.BROWSER as any, { keep_alive: 60000 }));
    const page = await browser.newPage();
    await page.setViewport({ width: 960, height: 540, deviceScaleFactor: 1 });
    // a game with rooms is opened in two more pages of this browser, which meet in one room (GCP.test.onTwoPlayers)
    const openPage = async () => { const p = await browser!.newPage(); await p.setViewport({ width: 960, height: 540, deviceScaleFactor: 1 }); return p; };
    const { report, shots, frames } = await verifyPage(page, url, { ...opts, openPage, compute: env.COMPUTE });
    // phones and tablets: the same game on an emulated iPhone and iPad, once it passed on the computer (src/verify-core.js)
    if (report.ok && profiles.length && !usesWebGPU) {
      const openDevicePage = async (p: { userAgent: string; deviceScaleFactor: number }, vp: { width: number; height: number }) => {
        const dp = await browser!.newPage();
        await dp.setUserAgent(p.userAgent);
        await dp.setViewport({ width: vp.width, height: vp.height, deviceScaleFactor: p.deviceScaleFactor, isMobile: true, hasTouch: true, isLandscape: vp.width > vp.height });
        return dp;
      };
      try { applyDeviceResults(report, await verifyDevices(openDevicePage, url, { profiles, orientation: device.orientation, readyTimeoutS: readyS, compute: env.COMPUTE })); }
      catch (e) { (report.notes as string[]).push('The phone and tablet check could not run: ' + String((e as Error).message || e).slice(0, 160)); }
    }
    const shot: Uint8Array | null = shots.length ? new Uint8Array(shots[0]) : null;   // the full-quality portrait when there is one, otherwise the first picture of the game in play past its loading screen
    return { report: { ...report, browser: 'cloudflare-browser-rendering' }, shot, frames: (frames || []).map((f: Uint8Array) => new Uint8Array(f)) };
  } catch (e) {
    return { report: { ok: false, browser: 'unavailable', summary: `The verification browser could not run: ${(e as Error).message}`, checks: [], errors: [] }, shot: null, frames: [] };
  } finally {
    try { await browser?.close(); } catch { /* already gone */ }
  }
}
export { b64 };

