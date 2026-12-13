// Sign-in and confirmation errors in the reader's words. Its own module so the confirmation dialogs, which every site
// loads, do not pull in the sign-in page.
import { ApiError, t } from './lib';

export function authError(x: unknown): string {
  const code = x instanceof ApiError ? x.code : '';
  switch (code) {
    case 'bad_email_code': return t('That code is not right. Use the code in the latest email from us.', '验证码不正确。请使用我们最新一封邮件中的验证码。');
    case 'code_expired': return t('This code has expired or had too many wrong tries. Ask for a new code.', '此验证码已过期或输错次数过多。请重新获取验证码。');
    case 'challenge_expired': return t('This sign-in timed out or had too many wrong codes. Start again with your email.', '此次登录已超时或输错验证码次数过多。请重新输入邮箱开始。');
    case 'email_failed': return t('We could not send the email right now. Try again in a few minutes.', '暂时无法发送邮件，请几分钟后再试。');
    case 'bad_token': return t('This link has expired or was already used. Create your account again to get a new link.', '此链接已过期或已被使用。请重新注册以获取新的链接。');
    case 'passkey_failed': return t('That passkey could not be verified. Try again, or sign in with an email code.', '无法验证该通行密钥。请重试，或使用邮箱验证码登录。');
    case 'passkey_unknown': return t('This passkey is not on any account here. Sign in with an email code, then add it on your account page.', '此通行密钥不属于本站的任何账户。请先使用邮箱验证码登录，再在账户页面添加它。');
    case 'passkey_expired': return t('This passkey request expired. Try again.', '此通行密钥请求已过期，请重试。');
    case 'rate_limited': return t('Too many attempts. Try again later.', '尝试次数过多，请稍后再试。');
    case 'admin_only': return t('Only administrator accounts can sign in here.', '仅限管理员邮箱登录。');
    default: return (x as Error)?.message || String(x);
  }
}
