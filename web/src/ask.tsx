// The site's own "are you sure?" dialog, in place of the browser's confirm() and prompt(): the same dialog look as the
// rest of the site, a red button for something that cannot be undone, and, for the biggest steps, a name to type first.
// ask() resolves true when the person goes ahead. AskHost is mounted once, at the root of the app.
import { useEffect, useState, type ReactNode } from 'react';
import { t } from './lib';
import { Button, Field, Input, Modal } from './ui';

export interface AskOptions {
  /** What happens, as a question. */
  title: ReactNode;
  /** More about it, under the question. */
  body?: ReactNode;
  /** The button that goes ahead: says what it does ("Delete", "Take offline"). */
  confirm: string;
  /** A step that loses something: the button is red. */
  danger?: boolean;
  /** For the biggest steps: this text must be typed before the button works. */
  typed?: string;
  typedLabel?: ReactNode;
}

let open: ((o: AskOptions) => Promise<boolean>) | null = null;

/** Asks before a step. Without the host (a page drawn outside the app) it falls back to the browser's dialog. */
export function ask(o: AskOptions): Promise<boolean> {
  if (open) return open(o);
  try { return Promise.resolve(window.confirm(typeof o.title === 'string' ? o.title : o.confirm)); } catch { return Promise.resolve(true); }
}

export function AskHost() {
  const [cur, setCur] = useState<{ o: AskOptions; done: (ok: boolean) => void } | null>(null);
  const [text, setText] = useState('');
  useEffect(() => {
    open = (o) => new Promise<boolean>((resolve) => { setText(''); setCur({ o, done: resolve }); });
    return () => { open = null; };
  }, []);
  if (!cur) return null;
  const { o } = cur, ready = !o.typed || text.trim() === o.typed;
  const finish = (ok: boolean) => { setCur(null); cur.done(ok); };
  return (
    <Modal onClose={() => finish(false)} title={o.title} footer={<>
      <Button variant="ghost" onClick={() => finish(false)}>{t('Cancel', '取消')}</Button>
      <Button variant={o.danger ? 'danger' : 'primary'} disabled={!ready} onClick={() => finish(true)}>{o.confirm}</Button>
    </>}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); if (ready) finish(true); }}>
        {o.body && <div className="mute" style={{ whiteSpace: 'pre-line' }}>{o.body}</div>}
        {o.typed && (
          <Field label={o.typedLabel || t('Type {text} to confirm', '输入 {text} 以确认', { text: o.typed })}>
            <Input value={text} onChange={(e) => setText(e.target.value)} autoFocus mono spellCheck={false} autoComplete="off" aria-label={t('Type {text} to confirm', '输入 {text} 以确认', { text: o.typed })} />
          </Field>
        )}
      </form>
    </Modal>
  );
}
