// Admin changes that need a fresh proof it is the admin (two-factor or a passkey within ten minutes, src/mfa.ts): the
// ones that move money, grant access, change who can do what, or lift a restriction (audit R01). Sanctions decisions and
// copyright decisions (disabling or restoring a game) are among them (money review P1-27 / A-02), and so are the jam
// prize changes: prizes, judges, jury scores and rankings, disqualifying an entry, freezing results and acting on an award.
export const CONFIRM = [/^\/purchases\/[^/]+\/refund$/, /^\/cases\//, /^\/refunds\//, /^\/grant-game$/, /^\/settings$/, /^\/users\/[^/]+$/, /^\/users\/[^/]+\/refund-review$/, /^\/stripe-sandbox\/clear$/, /^\/payouts\//, /^\/risk\/cases\/[^/]+\/action$/,
  /^\/games\/[^/]+$/, /^\/games\/[^/]+\/release\//, /^\/reviews\//, /^\/sanctions\/hits\/[^/]+$/, /^\/copyright$/, /^\/copyright\/[^/]+$/, /^\/game-reports\/[^/]+$/,
  /^\/hosting\/rollout$/, /^\/storage-requests\/[^/]+$/, /^\/social-reports\/[^/]+$/,
  // jam prizes: who wins the platform's money and how much (review 2026-12-19 E11)
  /^\/jams\/[^/]+\/prizes(\/[^/]+)?$/, /^\/jams\/[^/]+\/judges(\/[^/]+)?$/, /^\/jams\/[^/]+\/jury-(scores|rankings)$/,
  /^\/jams\/[^/]+\/entries\/[^/]+\/disqualify$/, /^\/jams\/[^/]+\/freeze$/, /^\/jam-awards\/[^/]+\/action$/,
  // paying a prize from the business account, and what is recorded about it (sanchai, 2026-12-22)
  /^\/prizes\/[^/]+\/(pay|extend|end|pass)$/, /^\/prize-payments\/[^/]+\/(paid|release|returned)$/];

export const adminSensitive = (path: string) => CONFIRM.some((re) => re.test(path));
