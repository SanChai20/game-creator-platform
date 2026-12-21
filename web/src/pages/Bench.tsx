// The workbench: a hosted bench embedded in the creator console. HearthCade keeps no workbench of its own. The bench
// runs the creator's own agents on their machine and reaches HearthCade only through the MCP server (/mcp), signed in
// for them by token exchange (src/norulo.ts). This page asks the server for a one-time client secret and mounts the
// bench with the vendor's embed script; everything inside the frame is the bench's own.
import { useEffect, useRef, useState } from 'react';
import { api, Link, t } from '../lib';
import { Button, Notice } from '../ui';
import { useFillWindow } from '../chromeless';
import './bench.css';

type Session = { client_secret: string; publishable_key: string; sdk: string };
type Instance = { mount(el: HTMLElement): Promise<void>; updateContext?(c: Record<string, unknown>): void; destroy?(): void };
type Sdk = { loadBench(pk: string): Promise<{ create(o: { fetchClientSecret: () => Promise<string> }): Instance }> };
declare global { interface Window { Norulo?: Sdk } }

const loaded = new Map<string, Promise<void>>();
/** Loads the embed script once per page view. */
function loadScript(src: string) {
  let p = loaded.get(src);
  if (!p) {
    p = new Promise<void>((ok, fail) => {
      const s = document.createElement('script');
      s.src = src; s.async = true;
      s.onload = () => ok();
      s.onerror = () => { loaded.delete(src); s.remove(); fail(new Error('script')); };
      document.head.append(s);
    });
    loaded.set(src, p);
  }
  return p;
}

export function BenchSkeleton() {
  useFillWindow(true);
  return <div className="bench-full"><BenchBar /><div className="bench-host bench-wait" aria-busy="true" /></div>;
}

function BenchBar() {
  return (
    <nav className="bench-bar" aria-label={t('Workbench', '工作台')}>
      <Link to="/console" className="bench-back" title={t('Back to the console', '返回控制台')} aria-label={t('Back to the console', '返回控制台')}>
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3.5 5.5 8l4.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
        <span>{t('Console', '控制台')}</span>
      </Link>
      <b className="bench-title">{t('Workbench', '工作台')}</b>
    </nav>
  );
}

export function Bench() {
  useFillWindow(true);
  const host = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [why, setWhy] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let gone = false, inst: Instance | undefined;
    setState('loading'); setWhy('');
    (async () => {
      // the first session tells the page which script and key to use; later secrets (the SDK refreshes) are fetched anew
      const first = await api<Session>('/norulo/session', { method: 'POST', body: {} });
      await loadScript(first.sdk);
      if (gone || !window.Norulo || !host.current) return;
      let spare: string | null = first.client_secret;
      const bench = await window.Norulo.loadBench(first.publishable_key);
      inst = bench.create({
        fetchClientSecret: async () => {
          if (spare) { const s = spare; spare = null; return s; }
          return (await api<Session>('/norulo/session', { method: 'POST', body: {} })).client_secret;
        },
      });
      await inst.mount(host.current);
      if (gone) { inst.destroy?.(); return; }
      inst.updateContext?.({ site: 'hearthcade-creator', page: 'console' });
      setState('ready');
    })().catch((e: unknown) => {
      if (gone) return;
      setWhy(e instanceof Error && e.message !== 'script' ? e.message : t('The workbench could not load. Check your connection and try again.', '工作台加载失败。请检查网络后重试。'));
      setState('failed');
    });
    return () => { gone = true; inst?.destroy?.(); if (host.current) host.current.textContent = ''; };
  }, [attempt]);

  return (
    <div className="bench-full">
      <BenchBar />
      {state === 'failed' && (
        <div className="bench-fail">
          <Notice tone="bad" title={t('The workbench did not open', '工作台没有打开')} actions={<Button size="sm" onClick={() => setAttempt((n) => n + 1)}>{t('Try again', '重试')}</Button>}>
            {why}
          </Notice>
        </div>
      )}
      <div ref={host} className={'bench-host' + (state === 'loading' ? ' bench-wait' : '')} aria-busy={state === 'loading'} hidden={state === 'failed'} />
    </div>
  );
}
