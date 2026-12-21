// The question a page asks when it arrived from the other site with a sign-in code (web/src/handoff.ts): which account
// the code is for, and whether to continue as it. Nothing is signed in before the yes (review 2026-12-20 F10), so a link
// carrying someone else's code cannot sign a visitor in as them unnoticed.
import { useState } from 'react';
import { t } from './lib';
import { Button, Modal } from './ui';
import { acceptArrivedHandoff, declineArrivedHandoff, type HandoffAccount } from './handoff';

export function HandoffPrompt({ account, onDone }: { account: HandoffAccount; onDone: (signedIn: boolean) => void }) {
  const [busy, setBusy] = useState(false);
  const answer = async (yes: boolean) => {
    setBusy(true);
    try { await (yes ? acceptArrivedHandoff() : declineArrivedHandoff()); } finally { setBusy(false); onDone(yes); }
  };
  return (
    <Modal onClose={() => void answer(false)}><div className="stack l">
      <h3 style={{ fontSize: 22 }}>{t('Continue as {name}?', '以 {name} 的身份继续？', { name: account.name || account.email })}</h3>
      <p className="mute">{t('You came here from a link that signs in as {name} ({email}). Continue only if this is your account.', '你通过一个链接来到这里，它会以 {name}（{email}）的身份登录。只有确认这是你自己的账号时才继续。', { name: account.name || account.email, email: account.email })}</p>
      <div className="row">
        <Button variant="primary" disabled={busy} onClick={() => void answer(true)}>{t('Continue', '继续')}</Button>
        <Button disabled={busy} onClick={() => void answer(false)}>{t('Not my account', '不是我的账号')}</Button>
      </div>
    </div></Modal>
  );
}
