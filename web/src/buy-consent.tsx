// The buyer's request for immediate access, asked on the site before Stripe Checkout opens for a game, a gift or a build
// skill. A game is digital content delivered at once: EU and UK law gives buyers 14 days to cancel unless they ask for it
// right away and accept losing that right. Sales are charged on the creator's own Stripe account (docs/stripe.md), and
// Stripe's own Checkout checkbox needs a terms URL on that account, so the site asks instead: the checkout call sends
// consent: true, and the server refuses it without (src/routes/api.ts checkout, consent_required).
import { useRef, useState, type ReactNode } from 'react';
import { t } from './lib';
import { siteUrl } from './site';
import { Button, Modal } from './ui';

export type ConsentKind = 'game' | 'gift' | 'skill';

const terms = () => <a className="hc-link" href={siteUrl('play', '/legal/terms')} target="_blank" rel="noreferrer">{t('Terms', '条款')}</a>;
const refunds = () => <a className="hc-link" href={siteUrl('play', '/legal/refunds')} target="_blank" rel="noreferrer">{t('refund policy', '退款政策')}</a>;

/** The sentence the buyer ticks, with the Terms and refund policy as links. */
export function consentText(kind: ConsentKind, giftFor?: string): ReactNode {
  if (kind === 'gift') return <>{t('I agree to the', '我同意')} {terms()} {t('and want {name} to get this game right away. I understand that gifts are non-refundable: neither of us can cancel or refund this purchase.', '，并希望 {name} 立即获得这款游戏。我了解礼物不可退款：我们双方都不能取消或退款。', { name: giftFor || '' })} ({refunds()})</>;
  if (kind === 'skill') return <>{t('I agree to the', '我同意')} {terms()} {t('and want this build skill shown to me right away. I understand that I then lose my right to cancel within 14 days, and that build skills are non-refundable.', '，并希望立即查看这项构建技能。我了解这样我将失去 14 天内取消的权利，且构建技能不可退款。')} ({refunds()})</>;
  return <>{t('I agree to the', '我同意')} {terms()} {t('and want access to this game right away. I understand that I then lose my right to cancel within 14 days; the platform\'s own refund policy still applies.', '，并希望立即获得这款游戏。我了解这样我将失去 14 天内取消的权利；平台自己的退款政策仍然适用。')} ({refunds()})</>;
}

/** The checkbox on its own, for a dialog that already has its own pay button (the gift dialog). */
export function ConsentCheck({ kind, giftFor, checked, onChange }: { kind: ConsentKind; giftFor?: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="hc-row hc-small" style={{ alignItems: 'flex-start', gap: 10, cursor: 'pointer' }}>
      <input className="hc-check" type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} style={{ marginTop: 3 }} />
      <span>{consentText(kind, giftFor)}</span>
    </label>
  );
}

/**
 * Asks before paying. `ask(kind)` opens the dialog and resolves true once the buyer ticked the box and pressed Continue,
 * false when they closed it. Render `dialog` somewhere in the page.
 */
export function useBuyConsent() {
  const [open, setOpen] = useState<{ kind: ConsentKind; title: string; price: string; giftFor?: string } | null>(null), [ok, setOk] = useState(false);
  const done = useRef<((v: boolean) => void) | null>(null);
  const finish = (v: boolean) => { done.current?.(v); done.current = null; setOpen(null); setOk(false); };
  const ask = (kind: ConsentKind, title: string, price: string, giftFor?: string) => new Promise<boolean>((resolve) => { done.current = resolve; setOk(false); setOpen({ kind, title, price, giftFor }); });
  const dialog = open && (
    <Modal onClose={() => finish(false)} title={open.kind === 'gift' ? t('Gift {title} to {name}', '将 {title} 赠送给 {name}', { title: open.title, name: open.giftFor || '' }) : open.kind === 'skill' ? t('Buy {title} build skill', '购买 {title} 构建技能', { title: open.title }) : t('Buy {title}', '购买 {title}', { title: open.title })}
      footer={<>
        <Button variant="ghost" onClick={() => finish(false)}>{t('Cancel', '取消')}</Button>
        <Button variant="primary" disabled={!ok} onClick={() => finish(true)}>{t('Continue to payment', '前往付款')} · {open.price}</Button>
      </>}>
      <div className="hc-col" style={{ gap: 14 }}>
        <p className="hc-mute hc-small">{t('You pay on the next page, with Stripe.', '你将在下一页通过 Stripe 付款。')}</p>
        <ConsentCheck kind={open.kind} giftFor={open.giftFor} checked={ok} onChange={setOk} />
      </div>
    </Modal>
  );
  return { ask, dialog };
}
