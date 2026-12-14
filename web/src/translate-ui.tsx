// Translate under a review or a creator's reply on the game page (src/review-translate.ts), like "Translate post" on
// social sites. Shown only when the text is in another language than the reader's site language (the Worker reads the
// language from the words, so a player on the 简体中文 site who writes in Japanese is offered Translate there too).
import { useState } from 'react';
import { api, locale, t, useLang } from './lib';

export type TextLang = 'en' | 'zh' | 'zh-TW' | 'ja' | 'ko' | 'es' | 'und' | '';
/** Mirrors needsTranslation in src/text-lang.ts: 简体 and 繁體 count as different languages. */
export const needsTranslation = (src: TextLang | null | undefined, reader: string) => !!src && src !== reader;

// translations already fetched on this page, by review, part, reader language and text
const kept = new Map<string, { text: string; from: TextLang }>();

const LANG_TAG: Record<string, string> = { zh: 'zh-Hans', 'zh-TW': 'zh-Hant' };
function langLabel(code: TextLang) {
  if (!code || code === 'und') return '';
  try { return new Intl.DisplayNames([locale()], { type: 'language' }).of(LANG_TAG[code] || code) || ''; } catch { return ''; }
}

export function TranslatableText({ slug, rref, part, text, lang, className }: { slug: string; rref?: string | null; part: 'review' | 'reply'; text: string; lang?: TextLang | null; className?: string }) {
  const reader = useLang();
  const key = `${slug}|${rref}|${part}|${reader}|${text}`;
  const [shown, setShown] = useState<string | null>(null), [busy, setBusy] = useState(false), [failed, setFailed] = useState(false);
  const done = kept.get(key);
  const showing = shown === key && done;
  const offer = !!rref && needsTranslation(lang, reader);

  const translate = async () => {
    setFailed(false);
    if (kept.has(key)) { setShown(key); return; }
    setBusy(true);
    try {
      const r = await api<{ text: string; from: TextLang; same: boolean }>(`/games/${encodeURIComponent(slug)}/reviews/${encodeURIComponent(rref || '')}/translate`, { body: { part, to: reader } });
      kept.set(key, { text: r.text, from: r.from });
      setShown(key);
    } catch { setFailed(true); } finally { setBusy(false); }
  };

  const from = showing ? langLabel(done.from) : '';
  return (
    <>
      <p className={className} lang={showing ? undefined : lang && lang !== 'und' ? lang : undefined}>{showing ? done.text : text}</p>
      {offer && (
        <div className="row fs-sm rv-translate">
          {showing ? (
            <>
              <span className="dim">{from ? t('Translated from {lang} by AI', '由 AI 译自{lang}', { lang: from }) : t('Translated by AI', '由 AI 翻译')}</span>
              <button type="button" className="linkish" onClick={() => setShown(null)}>{t('Show original', '查看原文')}</button>
            </>
          ) : (
            <button type="button" className="linkish" onClick={() => void translate()} disabled={busy} aria-busy={busy || undefined}>
              {busy ? t('Translating', '翻译中') + '…' : t('Translate', '翻译')}
            </button>
          )}
          {failed && <span className="dim">{t('Could not translate this right now. Try again later.', '暂时无法翻译，请稍后再试。')}</span>}
        </div>
      )}
    </>
  );
}
