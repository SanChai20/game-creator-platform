import { useRef, type ChangeEvent, type CompositionEvent } from 'react';
import { PROFILE_TEXT, limitText, textLength, validDisplayName } from '../../src/public-text.js';
import { t } from './lib';
import { Field, Input, Textarea } from './ui';

type TextProps = { value: string; onChange: (value: string) => void };
type TextControl = HTMLInputElement | HTMLTextAreaElement;

function useBoundedText({ value, onChange }: TextProps, max: number) {
  const composing = useRef(false);
  const commit = (next: string) => {
    // Let owners shorten an existing over-limit value without discarding the rest of their draft.
    onChange(textLength(next) < textLength(value) ? next : limitText(next, max));
  };
  return {
    value,
    onChange: (event: ChangeEvent<TextControl>) => composing.current ? onChange(event.currentTarget.value) : commit(event.currentTarget.value),
    onCompositionStart: () => { composing.current = true; },
    onCompositionEnd: (event: CompositionEvent<TextControl>) => { composing.current = false; commit(event.currentTarget.value); },
  };
}

export function DisplayNameField({ autoFocus, ...props }: TextProps & { autoFocus?: boolean }) {
  const input = useBoundedText(props, PROFILE_TEXT.nameMax);
  const n = textLength(props.value);
  const hint = t('Use a name of {min} to {max} characters.', '名称需为 {min} 到 {max} 个字符。', { min: PROFILE_TEXT.nameMin, max: PROFILE_TEXT.nameMax });
  return (
    <Field label={t('Display name', '显示名称')} hint={<>{hint} {n}/{PROFILE_TEXT.nameMax}</>}>
      <Input {...input} required autoComplete="nickname" autoFocus={autoFocus} aria-invalid={n > 0 && !validDisplayName(props.value)} />
    </Field>
  );
}

export function BioField(props: TextProps) {
  const input = useBoundedText(props, PROFILE_TEXT.bioMax);
  const n = textLength(props.value);
  return (
    <Field label={t('About you', '关于你')} hint={`${n}/${PROFILE_TEXT.bioMax}`}>
      <Textarea {...input} rows={2} aria-invalid={n > PROFILE_TEXT.bioMax}
        placeholder={t('A line about you and the games you like', '一句话介绍你和你喜欢的游戏')} />
    </Field>
  );
}
