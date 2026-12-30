// Optional Cloudflare Turnstile widget (explicit rendering).
// When `siteKey` is unset, renders nothing and loads zero external scripts (docs/worldwide-access.md).
// Loaded lazily only on pages that mount this component (Auth, copyright notice form).
import { useEffect, useRef } from 'react';
import { useLang, type Lang } from './lib';

const SCRIPT_URL = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

interface TurnstileApi {
  render(
    container: HTMLElement,
    opts: {
      sitekey: string;
      theme?: 'light' | 'dark' | 'auto';
      language?: string;
      action?: string;
      callback?: (token: string) => void;
      'expired-callback'?: () => void;
      'timeout-callback'?: () => void;
      'error-callback'?: () => void;
    },
  ): string;
  reset(widgetId?: string): void;
  remove(widgetId?: string): void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

const LANG_MAP: Record<Lang, string> = {
  en: 'en',
  zh: 'zh-cn',
  'zh-TW': 'zh-tw',
  ja: 'ja',
  ko: 'ko',
  es: 'es',
};

let apiPromise: Promise<TurnstileApi> | null = null;

function loadTurnstileApi(): Promise<TurnstileApi> {
  if (typeof window !== 'undefined' && window.turnstile) return Promise.resolve(window.turnstile);
  if (apiPromise) return apiPromise;
  apiPromise = new Promise<TurnstileApi>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(`script[src="${SCRIPT_URL}"]`);
    const finish = () => {
      if (window.turnstile) resolve(window.turnstile);
      else { apiPromise = null; reject(new Error('Verification widget unavailable')); }
    };
    const fail = () => { apiPromise = null; reject(new Error('Verification script failed to load')); };
    if (existing) {
      if (window.turnstile) { resolve(window.turnstile); return; }
      existing.addEventListener('load', finish, { once: true });
      existing.addEventListener('error', fail, { once: true });
      return;
    }
    const s = document.createElement('script');
    s.src = SCRIPT_URL;
    s.async = true;
    s.defer = true;
    s.addEventListener('load', finish, { once: true });
    s.addEventListener('error', fail, { once: true });
    document.head.appendChild(s);
  });
  return apiPromise;
}

export function TurnstileWidget({
  siteKey,
  action,
  onToken,
  onLoadError,
  resetKey = 0,
}: {
  siteKey?: string | null;
  action?: string;
  onToken: (token: string) => void;
  onLoadError?: () => void;
  resetKey?: number;
}) {
  const lang = useLang();
  const boxRef = useRef<HTMLDivElement>(null);
  const widgetIdRef = useRef<string | null>(null);
  const onTokenRef = useRef(onToken);
  const onLoadErrorRef = useRef(onLoadError);
  onTokenRef.current = onToken;
  onLoadErrorRef.current = onLoadError;

  useEffect(() => {
    if (!siteKey) return;
    let cancelled = false;
    onTokenRef.current('');
    loadTurnstileApi()
      .then((ts) => {
        if (cancelled || !boxRef.current) return;
        const theme = document.documentElement.dataset.theme === 'night' ? 'dark' : 'light';
        widgetIdRef.current = ts.render(boxRef.current, {
          sitekey: siteKey,
          theme,
          language: LANG_MAP[lang] || 'auto',
          ...(action ? { action } : {}),
          callback: (tok) => { if (!cancelled) onTokenRef.current(tok); },
          'expired-callback': () => { if (!cancelled) onTokenRef.current(''); },
          'timeout-callback': () => { if (!cancelled) onTokenRef.current(''); },
          'error-callback': () => { if (!cancelled) onTokenRef.current(''); },
        });
      })
      .catch(() => {
        if (!cancelled) {
          onTokenRef.current('');
          onLoadErrorRef.current?.();
        }
      });
    return () => {
      cancelled = true;
      if (widgetIdRef.current !== null) {
        try { window.turnstile?.remove(widgetIdRef.current); } catch { /* ignore */ }
        widgetIdRef.current = null;
      }
    };
  }, [siteKey, lang, action]);

  useEffect(() => {
    if (!siteKey || !resetKey || widgetIdRef.current === null) return;
    onTokenRef.current('');
    try { window.turnstile?.reset(widgetIdRef.current); } catch { /* ignore */ }
  }, [siteKey, resetKey]);

  if (!siteKey) return null;
  return <div ref={boxRef} className="hc-turnstile" style={{ minHeight: 65 }} />;
}
