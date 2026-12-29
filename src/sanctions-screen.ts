// Typed Worker/Node helper for M3 OFAC/BIS Sanctions Compact Binary Index (`HCSX` v1)
// and zero-alloc Wasm screening via `env.COMPUTE` (or local Wasm fallback in Node).
import type { Env } from './env';
// @ts-ignore plain JS module
import {
  computeM3CompileIndex,
  computeM3LoadIndex,
  computeM3ScreenBatch,
} from './compute-client.js';

export const SANCTIONS_INDEX_R2_KEY = 'sanctions/index.bin';

export type EntryType = 'individual' | 'entity' | 'any';
export type ListCode = 'SDN' | 'CONS' | 'EL' | 'DPL';
export type MatchLevel = 'review' | 'logged';

export interface ListedName {
  uid: string;
  list: ListCode;
  etype: EntryType;
  name: string;
  norm: string;
  countries: string;
  programs: string;
  primary: string;
}

export interface SanctionsMatch {
  name: ListedName;
  screened: string;
  score: number;
  countryMatch: boolean;
  level: MatchLevel;
}

export interface CompileIndexOptions {
  csv?: string;
  csvBytes?: Uint8Array;
  csvB64?: string;
  source?: 'csl' | 'ofac';
  storeR2Key?: string;
  loadIntoCache?: boolean;
  returnBinary?: boolean;
  returnBase64?: boolean;
}

export interface CompileIndexResult {
  compiled: boolean;
  loaded: boolean;
  source: string;
  versionHash: string;
  entryCount: number;
  nameCount: number;
  indexBytes: number;
  wasmMemoryBytes: number;
  counts: { sdn: number; cons: number; el: number; dpl: number };
  storedR2Key?: string;
  indexBin?: Uint8Array;
  indexB64?: string;
}

export interface LoadIndexOptions {
  r2Key?: string;
  indexBin?: Uint8Array;
  indexB64?: string;
  versionHash?: string;
}

export interface LoadIndexResult {
  loaded: boolean;
  skippedReload: boolean;
  versionHash: string;
  entryCount: number;
  nameCount: number;
  indexBytes: number;
  wasmMemoryBytes: number;
  r2Key?: string;
}

export interface ScreenCreatorInput {
  id: string;
  names: string[];
  countries: string[];
  etype?: EntryType;
}

export interface ScreenCreatorResult {
  id: string;
  matches: SanctionsMatch[];
}

export interface ScreenBatchOptions {
  r2Key?: string;
  expandNonLatin?: boolean;
  indexBin?: Uint8Array;
  indexB64?: string;
}

export interface ScreenBatchResult {
  versionHash: string;
  entryCount: number;
  nameCount: number;
  screenedCount: number;
  hitCreators: number;
  reviewCreators: number;
  loggedOnlyCreators: number;
  totalMatches: number;
  wasmMemoryBytes: number;
  results: ScreenCreatorResult[];
}

function resolveCompute(envOrCompute?: Pick<Env, 'COMPUTE'> | Fetcher | null): Fetcher | undefined {
  if (!envOrCompute) return undefined;
  if (typeof (envOrCompute as Fetcher).fetch === 'function') return envOrCompute as Fetcher;
  return (envOrCompute as Pick<Env, 'COMPUTE'>).COMPUTE;
}

export async function compileSanctionsIndex(
  envOrCompute: Pick<Env, 'COMPUTE'> | Fetcher | undefined,
  opts: CompileIndexOptions,
): Promise<CompileIndexResult> {
  return computeM3CompileIndex(resolveCompute(envOrCompute), opts);
}

export async function loadSanctionsIndex(
  envOrCompute: Pick<Env, 'COMPUTE'> | Fetcher | undefined,
  opts: LoadIndexOptions = {},
): Promise<LoadIndexResult> {
  return computeM3LoadIndex(resolveCompute(envOrCompute), opts);
}

export async function screenCreatorsBatch(
  envOrCompute: Pick<Env, 'COMPUTE'> | Fetcher | undefined,
  creators: ScreenCreatorInput[],
  opts: ScreenBatchOptions = {},
): Promise<ScreenBatchResult> {
  return computeM3ScreenBatch(resolveCompute(envOrCompute), {
    creators,
    expandNonLatin: opts.expandNonLatin ?? true,
    ...(opts.r2Key ? { r2Key: opts.r2Key } : {}),
    ...(opts.indexBin ? { indexBin: opts.indexBin } : {}),
    ...(opts.indexB64 ? { indexB64: opts.indexB64 } : {}),
  });
}
