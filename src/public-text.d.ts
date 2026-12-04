export const PROFILE_TEXT: { readonly nameMin: number; readonly nameMax: number; readonly bioMax: number };
export const JAM_TEXT: { readonly criteria: number; readonly criterion: number };
export const PLAYTEST_TEXT: { readonly questions: number; readonly question: number };
export function textLength(text: string): number;
export function limitText(text: string, max: number): string;
export function normalizedName(raw: unknown): string;
export function validDisplayName(raw: unknown): boolean;
