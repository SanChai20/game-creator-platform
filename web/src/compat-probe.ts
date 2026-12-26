// Measures what this browser and device can do, for the store page's compatibility verdict. Runs once per page load.
// Everything here asks the browser directly (a real WebGPU adapter request, real WebGL contexts) rather than guessing
// from the user agent; the user agent is used only to name the browser and system for minimum versions and known issues.
import { deviceKind } from './device-kind';
import { parseUA, type Device, type Feature, type Probe, type Tri } from './compat';

const SIMD = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]);
// Minimal valid WebAssembly module with a shared memory (flags=3, min=1, max=1) and i32.atomic.load:
// validates iff the browser engine supports Wasm threads, even when the store page itself is not cross-origin isolated.
const WASM_THREADS = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 5, 4, 1, 3, 1, 1, 10, 11, 1, 9, 0, 65, 0, 254, 16, 2, 0, 26, 11]);

/**
 * Whether this browser supports WebAssembly threads when the game is served cross-origin isolated (COOP/COEP).
 * Store pages themselves are not cross-origin isolated (SharedArrayBuffer is hidden until launch), so we check engine
 * support directly via WebAssembly.validate + Atomics + Worker (and verify SharedArrayBuffer / shared Memory when
 * already cross-origin isolated).
 */
export function detectWasmThreads(env: {
  WebAssembly?: { validate?: (bytes: Uint8Array) => boolean; Memory?: new (desc: { initial: number; maximum: number; shared: boolean }) => { buffer?: unknown } };
  Atomics?: unknown;
  Worker?: unknown;
  SharedArrayBuffer?: unknown;
  crossOriginIsolated?: boolean;
} = globalThis as unknown as {
  WebAssembly?: { validate?: (bytes: Uint8Array) => boolean; Memory?: new (desc: { initial: number; maximum: number; shared: boolean }) => { buffer?: unknown } };
  Atomics?: unknown;
  Worker?: unknown;
  SharedArrayBuffer?: unknown;
  crossOriginIsolated?: boolean;
}): boolean {
  if (typeof env.WebAssembly !== 'object' || !env.WebAssembly || typeof env.Atomics !== 'object' || !env.Atomics || typeof env.Worker !== 'function') return false;
  try {
    if (typeof env.WebAssembly.validate === 'function' && !env.WebAssembly.validate(WASM_THREADS)) return false;
    if (env.crossOriginIsolated) {
      if (typeof env.SharedArrayBuffer !== 'function' || typeof env.WebAssembly.Memory !== 'function') return false;
      const mem = new env.WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
      return typeof env.SharedArrayBuffer === 'function' && mem.buffer instanceof (env.SharedArrayBuffer as new (...args: unknown[]) => object);
    }
    // Non-isolated store page: check shared memory constructor if exposed, otherwise rely on Wasm threads validation + Atomics + Worker.
    if (typeof env.SharedArrayBuffer === 'function' && typeof env.WebAssembly.Memory === 'function') {
      try {
        new env.WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
        return true;
      } catch {
        // Some browsers disallow constructing shared Memory until crossOriginIsolated is enabled; validate() already passed.
      }
    }
    return typeof env.WebAssembly.validate === 'function' ? true : false;
  } catch {
    return false;
  }
}

function gl(): { webgl: boolean; webgl2: boolean; renderer: string; software: boolean | null } {
  let webgl = false, webgl2 = false, renderer = '';
  try {
    const c2 = document.createElement('canvas'), g2 = c2.getContext('webgl2');
    webgl2 = !!g2;
    const g1 = g2 ? null : ((document.createElement('canvas').getContext('webgl') || document.createElement('canvas').getContext('experimental-webgl')) as WebGLRenderingContext | null);
    webgl = !!g1 || webgl2;
    const g = (g2 || g1) as WebGLRenderingContext | null;
    if (g) {
      const ext = g.getExtension('WEBGL_debug_renderer_info');
      renderer = String((ext ? g.getParameter(ext.UNMASKED_RENDERER_WEBGL) : g.getParameter(g.RENDERER)) || '');
      g.getExtension('WEBGL_lose_context')?.loseContext();
    }
  } catch { /* no WebGL */ }
  const software = !renderer ? null : /swiftshader|llvmpipe|softpipe|software|basic render|microsoft basic|mesa offscreen/i.test(renderer) ? true : false;
  return { webgl, webgl2, renderer, software };
}

async function webgpu(): Promise<Tri> {
  const nav = navigator as Navigator & { gpu?: { requestAdapter: () => Promise<unknown> } };
  if (!nav.gpu) return false;
  try { return !!(await Promise.race([nav.gpu.requestAdapter(), new Promise((r) => setTimeout(() => r(undefined), 2500))])) || false; } catch { return false; }
}

const device = (touch: boolean): Device => deviceKind(touch);

let baseCached: Promise<Probe> | null = null;
let gpuCached: Promise<Tri> | null = null;
/** What this browser has. WebGPU's adapter request runs only when a game asks for it. */
export function probe(opts?: { needWebGpu?: boolean }): Promise<Probe> {
  baseCached ??= Promise.resolve().then(() => {
    const g = gl(), touch = navigator.maxTouchPoints > 0 || 'ontouchstart' in window;
    const fine = matchMedia('(any-pointer: fine)').matches, dev = device(touch);
    const has = (v: unknown): Tri => !!v;
    let simd: Tri = null;
    try { simd = typeof WebAssembly === 'object' ? WebAssembly.validate(SIMD) : false; } catch { simd = false; }
    const el = document.createElement('div') as HTMLDivElement & { webkitRequestFullscreen?: unknown };
    const features: Partial<Record<Feature, Tri>> = {
      'webassembly': typeof WebAssembly === 'object',
      'wasm-simd': simd,
      // Games needing threads are served cross-origin isolated at launch, so check browser capability rather than store isolation.
      'wasm-threads': detectWasmThreads(),
      'web-audio': has(window.AudioContext || (window as unknown as { webkitAudioContext?: unknown }).webkitAudioContext),
      'audio-worklet': has(window.AudioWorkletNode),
      'pointer-lock': dev === 'desktop' ? has(el.requestPointerLock) : has(el.requestPointerLock) && fine,
      'fullscreen': has(el.requestFullscreen || el.webkitRequestFullscreen) && document.fullscreenEnabled !== false,
      'web-workers': has(window.Worker),
      'offscreen-canvas': has(window.OffscreenCanvas),
      'indexeddb': has(window.indexedDB),
      'webxr': has((navigator as Navigator & { xr?: unknown }).xr) ? null : false,  // the API exists; whether a headset is there is only known when the game asks
      'webrtc': has(window.RTCPeerConnection),
      'es-modules': 'noModule' in HTMLScriptElement.prototype,
      'import-maps': typeof HTMLScriptElement.supports === 'function' ? HTMLScriptElement.supports('importmap') : false,
      'device-motion': has(window.DeviceMotionEvent) ? (dev === 'desktop' ? null : true) : false,
    };
    const pads = (() => { try { return Array.from(navigator.getGamepads?.() || []).some(Boolean); } catch { return false; } })();
    const { browser, os } = parseUA(navigator.userAgent, navigator.maxTouchPoints);
    const mem = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
    return {
      graphics: { canvas: has(document.createElement('canvas').getContext('2d')), webgl: g.webgl, webgl2: g.webgl2, webgpu: false },
      gpu: g.software === null ? null : g.software ? 'software' : 'hardware', renderer: g.renderer,
      features,
      // A keyboard cannot be detected. On a computer assume one; on a phone or tablet it is unknown (one may be attached).
      input: { keyboard: dev === 'desktop' ? true : null, mouse: fine ? true : dev === 'desktop' ? null : false, touch: touch ? true : dev === 'desktop' ? false : null, gamepad: pads ? true : has(navigator.getGamepads) ? null : false },
      device: dev, browser, os,
      memory_gb: typeof mem === 'number' ? mem : null,
      orientation: innerWidth >= innerHeight ? 'landscape' : 'portrait',
    };
  });
  if (!opts?.needWebGpu) return baseCached;
  gpuCached ??= webgpu();
  return Promise.all([baseCached, gpuCached]).then(([base, gpu]) => ({ ...base, graphics: { ...base.graphics, webgpu: gpu } }));
}
