// The translations of the legal pages, one file per language, loaded only when a reader needs one. Each is a faithful
// translation of web/src/legal-text.ts with the same shape (tests/legal-i18n.mjs); the English text prevails if they differ.
import type { LegalDoc, LegalVars, Section } from '../legal-text.ts';

export type LegalTextFn = (doc: LegalDoc, v: LegalVars) => Section[];
const LOADERS = {
  zh: () => import('./zh.ts'), 'zh-TW': () => import('./zh-TW.ts'), ja: () => import('./ja.ts'), ko: () => import('./ko.ts'), es: () => import('./es.ts'),
} satisfies Record<string, () => Promise<{ legalText: LegalTextFn }>>;
export type LegalLang = keyof typeof LOADERS;
export const LEGAL_LANGS = Object.keys(LOADERS) as LegalLang[];
export const hasLegalText = (l: string): l is LegalLang => l in LOADERS;
export const loadLegalText = (l: LegalLang): Promise<LegalTextFn> => LOADERS[l]().then((m) => m.legalText);
