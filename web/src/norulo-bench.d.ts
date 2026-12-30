// Types for the Norulo V2 embed SDK (bench.js). Mirrors https://norulo.com/v1/bench.d.ts.

export type NoruloThemeMode = 'light' | 'dark' | 'system';

export type NoruloLocale = 'en' | 'zh-Hans' | 'zh-Hant' | 'ja' | 'ko' | 'es' | 'fr' | 'de' | (string & {});

export interface NoruloClientTool<I = Record<string, unknown>, O = unknown> {
  name: string;
  description?: string;
  inputSchema?: { type: 'object'; properties?: Record<string, unknown>; required?: string[]; [k: string]: unknown };
  confirm?: boolean;
  handler: (input: I) => O | Promise<O>;
}

export interface NoruloCreateOptions {
  fetchClientSecret: () => string | Promise<string>;
  followPage?: boolean;
  locale?: NoruloLocale;
  theme?: NoruloThemeMode;
  mode?: NoruloThemeMode;
  accent?: string;
  context?: unknown;
  title?: string;
  back?: boolean | { label?: string };
  readyTimeoutMs?: number;
}

export interface NoruloErrorEvent {
  code: string;
  message?: string;
  status?: number;
}

export interface NoruloReadyEvent {
  benchId: string;
  locale: string | null;
}

export interface NoruloPluginEvent {
  event: string;
  data: Record<string, unknown>;
}

export interface NoruloEventMap {
  ready: NoruloReadyEvent;
  error: NoruloErrorEvent;
  back: unknown;
  plugin: NoruloPluginEvent;
  '*': { event: string; data: unknown };
}

export interface NoruloBenchInstance {
  mount(target: string | Element): Promise<unknown>;
  isReady?(): boolean;
  updateContext?(context: unknown): NoruloBenchInstance | void;
  setTheme?(theme: NoruloThemeMode | { mode?: NoruloThemeMode; accent?: string | null }): NoruloBenchInstance | void;
  setLocale?(locale: NoruloLocale): NoruloBenchInstance | void;
  setBack?(back: boolean | { label?: string } | null): NoruloBenchInstance | void;
  onBack?(handler: () => void): () => void;
  sendPrompt?(text: string): NoruloBenchInstance | void;
  registerClientTools?(tools: NoruloClientTool<any, any>[]): () => void;
  on?<K extends keyof NoruloEventMap>(event: K, handler: (data: NoruloEventMap[K]) => void): () => void;
  on?(event: string, handler: (data: unknown) => void): () => void;
  destroy?(): void;
}

export interface NoruloBench {
  benchId?: string;
  origin?: string;
  create(options: NoruloCreateOptions): NoruloBenchInstance;
}

export interface NoruloSdk {
  loadBench(publishableKey: string): Promise<NoruloBench>;
}

declare global {
  interface Window {
    Norulo?: NoruloSdk;
  }
}
