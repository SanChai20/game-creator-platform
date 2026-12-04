// Public profile text is counted in Unicode code points, including supplementary CJK and emoji.
export const PROFILE_TEXT = { nameMin: 2, nameMax: 16, bioMax: 120 };
export const JAM_TEXT = { criteria: 5, criterion: 40 };
export const PLAYTEST_TEXT = { questions: 5, question: 160 };
export const textLength = (text) => Array.from(text.normalize('NFC')).length;
export function limitText(text, max) {
  const chars = Array.from(text.normalize('NFC'));
  return chars.length <= max ? text : chars.slice(0, max).join('');
}

export const normalizedName = (raw) => typeof raw === 'string' ? raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().normalize('NFC') : '';
export function validDisplayName(raw) {
  const n = textLength(normalizedName(raw));
  return n >= PROFILE_TEXT.nameMin && n <= PROFILE_TEXT.nameMax;
}
