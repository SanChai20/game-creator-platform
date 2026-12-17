// Admin changes that need a fresh proof it is the admin (two-factor or a passkey within ten minutes, src/mfa.ts): the
// ones that move money, grant access, change who can do what, or lift a restriction (audit R01). Sanctions decisions and
// copyright decisions (disabling or restoring a game) are among them (money review P1-27 / A-02).
export const CONFIRM = [/^\/purchases\/[^/]+\/refund$/, /^\/cases\//, /^\/refunds\//, /^\/grant-game$/, /^\/settings$/, /^\/users\/[^/]+$/, /^\/users\/[^/]+\/refund-review$/, /^\/stripe-sandbox\/clear$/, /^\/payouts\//, /^\/risk\/cases\/[^/]+\/action$/,
  /^\/games\/[^/]+$/, /^\/games\/[^/]+\/release\//, /^\/reviews\//, /^\/sanctions\/hits\/[^/]+$/, /^\/copyright$/, /^\/copyright\/[^/]+$/, /^\/game-reports\/[^/]+$/,
  /^\/hosting\/rollout$/, /^\/storage-requests\/[^/]+$/, /^\/social-reports\/[^/]+$/];

export const adminSensitive = (path: string) => CONFIRM.some((re) => re.test(path));
