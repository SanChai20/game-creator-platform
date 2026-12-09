// The legal pages linked from the footer: terms, privacy, cookies and storage, refunds.
import { Fragment, type ReactNode } from 'react';
import { Link, t, useApp } from '../lib';
import { OPERATOR, DEFAULT_BRAND } from '../operator';
import { currentSite } from '../site';
import { SkT, SkText } from '../ui/skeleton';

export type LegalDoc = 'terms' | 'privacy' | 'cookies' | 'refunds';
export const LEGAL_DOCS: LegalDoc[] = ['terms', 'privacy', 'cookies', 'refunds'];
export const legalTitle = (d: LegalDoc) => ({
  terms: t('Terms of service', '服务条款'), privacy: t('Privacy policy', '隐私政策'), cookies: t('Cookies and storage', 'Cookie 与本地存储'), refunds: t('Refund policy', '退款政策'),
}[d]);

/** The date each text takes effect. Change it whenever that text changes in a meaningful way. */
const EFFECTIVE: Record<LegalDoc, string> = { terms: '2026-12-09', privacy: '2026-12-09', cookies: '2026-11-19', refunds: '2026-12-09' };

const S = ({ h, children }: { h: string; children: ReactNode }) => (
  <section className="hc-col" style={{ gap: 12 }}>
    <h2 className="hc-display">{h}</h2>
    {children}
  </section>
);

/** Turns the email addresses and the operator's site inside a translated sentence into links. */
function linked(text: string): ReactNode {
  const parts = text.split(/([\w.+-]+@[\w-]+(?:\.[\w-]+)+|horylo\.com\b)/);
  return parts.map((p, i) => (i % 2 === 0 ? <Fragment key={i}>{p}</Fragment>
    : p.includes('@') ? <a key={i} className="hc-link" href={`mailto:${p}`}>{p}</a> : <a key={i} className="hc-link" href={OPERATOR.url} target="_blank" rel="noreferrer">{p}</a>));
}
const P = ({ children }: { children: string }) => <p>{linked(children)}</p>;

export function Legal({ doc }: { doc: LegalDoc }) {
  const { config } = useApp(), s = config.settings, brand = String(s.brand_name || DEFAULT_BRAND);
  const hours = Number(s.refund_window_hours ?? 24), minutes = Number(s.refund_max_play_minutes ?? 10), limitN = Number(s.refund_limit_count ?? 3), limitDays = Number(s.refund_limit_days ?? 30), cut = Number(s.platform_fee_percent ?? 10), openCut = Number(s.platform_fee_open_percent ?? cut), skillPct = Number(s.skill_fee_percent ?? 5);
  const op = OPERATOR.name, legal = OPERATOR.legalEmail, support = String(s.support_email || OPERATOR.supportEmail), state = OPERATOR.jurisdiction;

  const body: Record<LegalDoc, ReactNode> = {
    terms: <>
      <S h={t('Who we are', '我们是谁')}>
        <P>{t('These Terms govern your use of {brand} (the “Service”), which is developed and operated by {op}, a {state} limited liability company (“Horylo”, “we”, “us”).', '本条款适用于你对 {brand}（“本服务”）的使用。本服务由 {op}（一家 {state} 州有限责任公司，以下称“Horylo”或“我们”）开发和运营。', { brand, op, state })}</P>
        <P>{t('By using the Service, you agree to these Terms with {op}. If you do not agree, do not use the Service.', '使用本服务即表示你与 {op} 就本条款达成协议。如果你不同意，请不要使用本服务。', { op })}</P>
        <P>{t('The Service hosts web games made by creators with their own AI agents, and lets players find, play, rate and buy them.', '本服务托管由创作者借助自己的 AI 智能体制作的网页游戏，玩家可以在这里发现、游玩、评价和购买游戏。')}</P>
      </S>
      <S h={t('Accounts and age limits', '账户与年龄限制')}>
        <P>{t('You must be at least 13 years old to use the Service, and older if the law where you live sets a higher minimum age. If you are under the age of majority where you live, a parent or guardian must agree to these Terms for you.', '你必须年满 13 周岁才能使用本服务；如果你所在地区的法律规定了更高的最低年龄，则以该年龄为准。如果你未达到所在地区的成年年龄，须由父母或监护人代你同意本条款。')}</P>
        <P>{t('Games marked 18+ contain sexual content or graphic violence. Only players aged 18 or older may open them, and you confirm your age before playing.', '标记为 18+ 的游戏含有性内容或血腥暴力，仅限年满 18 岁的玩家打开，游玩前需确认你的年龄。')}</P>
        <P>{t('Give accurate account details, keep your sign-in safe, and tell us at once if you think someone else is using your account. You are responsible for what happens under your account.', '请提供真实的账户信息，妥善保管登录方式，如怀疑账户被他人使用请立即通知我们。你需对账户下发生的一切行为负责。')}</P>
      </S>
      <S h={t('Your content and creator uploads', '你的内容与创作者上传')}>
        <P>{t('You keep the rights to what you make or upload: games, their files, listings, screenshots, reviews and your display name (“your content”).', '你保留对自己制作或上传的内容的权利，包括游戏及其文件、商店信息、截图、评价和显示名称（“你的内容”）。')}</P>
        <P>{t('You give {op} a worldwide, non-exclusive, royalty-free licence to host, store, copy, run, verify, scan, display, distribute and promote your content, as needed to operate, improve and promote the Service. The licence lasts while your content is on the Service, and afterwards for backups and for players who already bought a game.', '你授予 {op} 一项全球范围、非独占、免版税的许可，可在运营、改进和推广本服务所需的范围内托管、存储、复制、运行、验证、扫描、展示、分发和推广你的内容。该许可在你的内容留存于本服务期间有效，之后在备份范围内及对已购买游戏的玩家继续有效。', { op })}</P>
        <P>{t('Creators who sell games or build skills first set up a selling account: a Stripe account in their own name, which Stripe verifies, under Stripe’s own terms (including the Stripe Connected Account Agreement). The creator is the seller of what they sell. Each payment is charged on the creator’s Stripe account, and Stripe pays the creator out to their bank. {op} takes a platform fee from each sale ({cut}% of a game sale) and never holds creators’ money. Stripe charges its own processing fees on the creator’s account, and may ask the creator for information, or hold or limit their account, under its terms.', '出售游戏或构建技能的创作者需要先开通收款商户账户：一个以创作者本人名义开设、由 Stripe 核验、受 Stripe 自身条款（包括《Stripe 关联账户协议》）约束的 Stripe 账户。创作者是其所售商品的卖家。每笔付款都在创作者的 Stripe 账户中收取，并由 Stripe 打款到创作者的银行账户。{op} 从每笔销售中收取平台费用（游戏销售的 {cut}%），从不代管创作者的资金。Stripe 会在创作者的账户中收取其支付手续费，并可能根据其条款要求创作者提供信息，或暂扣、限制其账户。', { op, cut })}</P>
        <P>{t('Creators are responsible for their sales, including the taxes that apply to them. They bear the cost of refunds and disputes on their sales, including Stripe’s fees, and a sale that is refunded, or disputed by the buyer with their bank, no longer counts as sold.', '创作者对其销售负责，包括适用于其的税费。创作者承担其销售产生的退款和争议成本，包括 Stripe 的相关费用；被退款或被买家向银行发起争议的销售不再计为已售。')}</P>
        {openCut < cut && <P>{t('For a game that shares its build skill for free (Open Implementation), the platform’s share is {open}% instead, on sales made while it is shared for free.', '对免费分享构建技能（开放实现）的游戏，在免费分享期间产生的销售中，平台分成改为 {open}%。', { open: openCut })}</P>}
        <P>{t('Creators can also sell their game’s build skill in the Creator Store. A build skill is written guidance, never source code. A skill sale works like a game sale, and the platform fee is the skill commission ({pct}%); the game’s own sales then keep the standard fee. Build skill purchases are final and non-refundable.', '创作者也可以在创作者商店出售游戏的构建技能。构建技能是文字指导，从不包含源代码。技能销售与游戏销售方式相同，平台费用为技能佣金（{pct}%）；此时游戏自身的销售按标准费用收取。构建技能的购买为最终交易，不可退款。', { pct: skillPct })}</P>
        <P>{t('Creators confirm they own or have permission for everything in a game, and that it follows these Terms. Only web games are accepted. Games for adults must declare that content. A game may be refused, hidden or taken offline if it breaks these Terms or the law.', '创作者确认自己拥有或已获授权使用游戏中的全部内容，且游戏符合本条款。平台仅接受网页游戏。面向成人的游戏必须声明相关内容。违反本条款或法律的游戏可能会被拒绝、隐藏或下线。')}</P>
      </S>
      <S h={t('Creators: refunds, disputes and negative balances', '创作者：退款、争议与负余额')}>
        <P>{t('{op} handles refunds for creators’ sales under the Refund policy. Buyers refund eligible games themselves, and {op} can also refund a sale itself: when it approves a refund request, when the law requires a refund, when a payment was made twice, or when a sale was unauthorised or fraudulent. Every refund is paid from the creator’s Stripe balance; {op} gives back its fee for that sale, and Stripe does not return its processing fee.', '{op} 按《退款政策》处理创作者销售的退款。买家可以自行为符合条件的游戏退款，{op} 也可以自行为某笔销售退款：批准退款申请时、法律要求退款时、重复付款时，或销售未经授权或属于欺诈时。每笔退款都从创作者的 Stripe 余额中支付；{op} 会退回该笔销售的平台费用，而 Stripe 不会退还其支付手续费。', { op })}</P>
        <P>{t('When a buyer disputes a payment with their bank (a chargeback), Stripe takes the disputed amount and its dispute fee from the creator’s Stripe balance, and the creator can answer the dispute with evidence from their Stripe Dashboard. If the creator wins, Stripe returns the disputed amount; whether it also returns its dispute fee is up to Stripe’s terms. {op} keeps its fee while a dispute is open and when the creator wins it. If the creator loses, {op} gives back its fee for that sale.', '当买家向银行对付款发起争议（拒付）时，Stripe 会从创作者的 Stripe 余额中扣除争议金额及其争议费用，创作者可以在其 Stripe 控制台中提交证据回应争议。如果创作者胜诉，Stripe 会退回争议金额；是否同时退回争议费用，以 Stripe 的条款为准。争议处理期间以及创作者胜诉时，{op} 保留该笔销售的平台费用；如果创作者败诉，{op} 会退回该笔销售的平台费用。', { op })}</P>
        <P>{t('Because refunds, disputes and Stripe’s fees come out of the creator’s Stripe balance, that balance can go below zero, for example when a dispute arrives after the money was paid out. Stripe recovers a negative balance from the creator’s later sales or by debiting the bank account on their Stripe account, under Stripe’s terms, and may hold payouts until it is repaid. {op} does not pay or collect a creator’s negative balance.', '由于退款、争议和 Stripe 的费用都从创作者的 Stripe 余额中扣除，该余额可能变为负数，例如款项已打到银行后才收到争议。Stripe 会依其条款从创作者之后的销售款中，或从其 Stripe 账户绑定的银行账户中扣款，收回负余额，并可能在还清前暂停打款。{op} 不代付也不代收创作者的负余额。', { op })}</P>
      </S>
      <S h={t('Purchases and virtual items', '购买与虚拟物品')}>
        <P>{t('Games, gifts and build skills are sold by the creators who made them: you pay the creator, through Stripe, on the creator’s own Stripe account. {op} runs the store and the checkout, takes a fee from each sale, and handles refunds under the Refund policy for the creators. Creator licenses are sold by {op}. Prices are shown before you pay.', '游戏、礼物和构建技能由制作它们的创作者销售：你通过 Stripe 向创作者自己的 Stripe 账户付款。{op} 运营商店和结账流程，从每笔销售中收取费用，并代创作者按《退款政策》处理退款。创作者许可证由 {op} 销售。价格会在付款前显示。', { op })}</P>
        <P>{t('Buying a game gives you a personal, non-transferable licence to play it on the Service, not ownership of the game. The licence ends if the game is refunded or your account is closed for breaking these Terms.', '购买游戏即获得在本服务上游玩该游戏的个人、不可转让的许可，而非游戏的所有权。如果该游戏已退款，或你的账户因违反本条款被关闭，该许可即告终止。')}</P>
        <P>{t('Virtual items, in-game currency, scores and progress have no cash value, cannot be exchanged for money, and are not your property. They are non-refundable unless the law requires otherwise, and they may change or disappear if a game is updated or removed.', '虚拟物品、游戏内货币、分数和进度没有现金价值，不能兑换为金钱，也不属于你的财产。除非法律另有规定，这些内容不予退款；游戏更新或下架时，它们可能发生变化或消失。')}</P>
        <P>{t('Refunds for games follow the Refund policy.', '游戏退款适用《退款政策》。')}</P>
        <P>{t('A game is digital content you can play as soon as you pay. Before you pay for one, you tick a box to ask for that immediate access and agree that you lose any legal right to cancel the purchase within 14 days, such as the one EU and UK law gives. The Refund policy still applies.', '游戏属于付款后即可游玩的数字内容。付款前，你需勾选确认要求立即获得访问权限，并同意因此放弃任何法定的 14 天内撤销购买的权利（例如欧盟和英国法律赋予的该项权利）。《退款政策》仍然适用。')}</P>
      </S>
      <S h={t('Rules of conduct', '行为规范')}>
        <P>{t('Do not use the Service to:', '不得利用本服务：')}</P>
        <ul>
          <li>{t('harass, threaten or impersonate anyone, or post hateful, sexual or violent content outside games declared for it;', '骚扰、威胁或冒充他人，或在未作相应声明的游戏之外发布仇恨、色情或暴力内容；')}</li>
          <li>{t('publish copies of other creators’ games, malware, scams, or anything unlawful;', '发布其他创作者游戏的副本、恶意软件、诈骗内容或任何违法内容；')}</li>
          <li>{t('cheat, exploit bugs, get around payments, trials or age checks, or tamper with other players’ data;', '作弊、利用漏洞、绕过付款、试玩或年龄确认，或篡改其他玩家的数据；')}</li>
          <li>{t('attack, overload, scrape or reverse engineer the Service, or reach accounts or data that are not yours;', '攻击、超负荷访问、抓取或逆向工程本服务，或访问不属于你的账户或数据；')}</li>
          <li>{t('write reviews that are dishonest or not about the game.', '发布不真实或与游戏无关的评价。')}</li>
        </ul>
      </S>
      <S h={t('Termination', '终止')}>
        <P>{t('You can stop using the Service at any time and ask us to close your account.', '你可以随时停止使用本服务，并要求我们关闭你的账户。')}</P>
        <P>{t('We may suspend or close an account, or remove content, if it breaks these Terms, puts players or the Service at risk, or when the law requires it. Where we can, we tell you why. Sections that by their nature should last, such as the licences already given for bought games, disclaimers and governing law, continue after termination.', '如果账户或内容违反本条款、危及玩家或本服务，或法律有此要求，我们可能会暂停或关闭账户、删除内容。在可行时，我们会告知原因。按其性质应继续有效的条款，例如已购买游戏的许可、免责声明和适用法律，在终止后继续有效。')}</P>
      </S>
      <S h={t('Disclaimers and liability', '免责声明与责任限制')}>
        <P>{t('The Service is provided “as is”. Games are made by their creators, who are responsible for them. To the extent the law allows, {op} is not liable for indirect or consequential losses, and its total liability to you is limited to the amount you paid for purchases on the Service in the 12 months before the claim. Nothing in these Terms limits rights that consumer law gives you.', '本服务按“现状”提供。游戏由其创作者制作，并由创作者负责。在法律允许的范围内，{op} 不对间接或后果性损失承担责任，且对你的全部责任以你在索赔前 12 个月内在本服务上购买所支付的金额为限。本条款不限制消费者保护法赋予你的任何权利。', { op })}</P>
      </S>
      <S h={t('Governing law', '适用法律')}>
        <P>{t('These Terms are governed by the laws of the State of {state}, United States, without regard to its conflict of laws rules. Disputes go to the state or federal courts located in {state}, unless the law where you live gives you the right to bring them at home.', '本条款受美国 {state} 州法律管辖，不适用其冲突法规则。争议由位于 {state} 州的州法院或联邦法院管辖，除非你所在地的法律赋予你在当地提起诉讼的权利。', { state })}</P>
      </S>
      <S h={t('Changes and contact', '变更与联系方式')}>
        <P>{t('We may update these Terms. The effective date above shows the current version, and we will tell you about important changes before they apply. Using the Service after that means you accept them.', '我们可能会更新本条款。页首的生效日期显示当前版本，重要变更生效前我们会通知你。此后继续使用本服务即表示你接受变更。')}</P>
        <P>{t('Questions about these Terms can be sent to {email}.', '关于本条款的问题，请发送至 {email}。', { email: legal })}</P>
      </S>
    </>,
    privacy: <>
      <S h={t('Who we are', '我们是谁')}>
        <P>{t('This Privacy Policy explains how {op} (“we”) collects and uses information when you use {brand}. {op} is the data controller for the Service.', '本隐私政策说明 {op}（“我们”）在你使用 {brand} 时如何收集和使用信息。{op} 是本服务的数据控制者。', { op, brand })}</P>
      </S>
      <S h={t('What we collect', '我们收集的信息')}>
        <ul>
          <li>{t('Account: email address, display name, your role (player, creator, administrator) and how you sign in.', '账户信息：电子邮箱、显示名称、身份（玩家、创作者、管理员）以及登录方式。')}</li>
          <li>{t('Gameplay: games you play and for how long, trial time, saves, stats and leaderboard entries that games keep with us, messages relayed in multiplayer rooms, purchases and reviews.', '游玩信息：你游玩的游戏及时长、试玩时间、游戏在我们这里保存的存档、统计数据和排行榜记录、多人房间中转发的消息、购买记录和评价。')}</li>
          <li>{t('Friends: your friend code, your friends and friend requests, who you blocked, your status and privacy choices, your chat messages with friends, game invites, and reports you send.', '好友信息：你的好友码、好友与好友请求、你屏蔽的人、你的状态与隐私设置、你与好友的聊天消息、游戏邀请，以及你提交的举报。')}</li>
          <li>{t('Creators: projects, uploaded files, versions, verification screenshots, listings and agent connections. For a creator who sells: their selling account’s id and country, and whether it can take payments. The identity and bank details Stripe asks for go to Stripe directly; we do not receive them.', '创作者信息：项目、上传的文件、版本、验证截图、商店信息和智能体连接。对于开展销售的创作者：其收款商户账户的 ID 和国家/地区，以及该账户能否收款。Stripe 要求提供的身份和银行信息直接提交给 Stripe，我们不会收到。')}</li>
          <li>{t('Device, coarsely: the kind of device and the browser family, plus IP addresses in short-lived security logs. No exact browser version and no fingerprinting.', '粗略的设备信息：设备类型和浏览器种类，以及短期安全日志中的 IP 地址。不包括具体浏览器版本，也不做设备指纹识别。')}</li>
          <li>{t('Payments: Stripe, our payment processor, handles card and bank details. We see the result of a payment, never your full card number.', '支付信息：银行卡与银行账户信息由我们的支付处理方 Stripe 处理。我们只能看到付款结果，永远看不到你的完整卡号。')}</li>
          <li>{t('What you send us: messages to support or to {email}.', '你发给我们的内容：发送给客服或 {email} 的消息。', { email: legal })}</li>
        </ul>
      </S>
      <S h={t('Why we use it', '我们为何使用这些信息')}>
        <P>{t('To run your account, let you play and buy games, show creators how their games are played, check games for safety and originality, prevent fraud and abuse, answer you, and meet legal and tax duties. We do not sell personal information, do not share it for targeted advertising, and do not show third-party ads.', '用于运行你的账户、让你游玩和购买游戏、向创作者展示游戏的游玩情况、检查游戏的安全性和原创性、防止欺诈和滥用、回复你的消息，以及履行法律和税务义务。我们不出售个人信息，不为定向广告共享个人信息，也不展示第三方广告。')}</P>
      </S>
      <S h={t('Who we share it with', '我们与谁共享')}>
        <ul>
          <li>{t('Hosting: Cloudflare runs the Service and the games, including the automated checks of uploaded games.', '托管：Cloudflare 运行本服务和游戏，包括对上传游戏的自动检查。')}</li>
          <li>{t('Payments: Stripe processes purchases and refunds.', '支付：Stripe 处理购买和退款。')}</li>
          <li>{t('Creators you buy from: a game, gift or build skill is paid to its creator’s own Stripe account, so that creator, as the seller, can see the payment in their Stripe Dashboard with your email address and the details Stripe shows sellers, such as the card brand, its last four digits and its country. Creator licenses are paid to {op} and are not shared with creators.', '你购买的创作者：游戏、礼物或构建技能的款项会付到其创作者自己的 Stripe 账户，因此该创作者作为卖家，可以在 Stripe 控制台中看到这笔付款、你的电子邮箱，以及 Stripe 向卖家展示的信息，例如卡组织、卡号后四位和发卡国家/地区。创作者许可证付给 {op}，不会与创作者共享。', { op })}</li>
          <li>{t('Analytics: play statistics are computed by us on our own hosting; no outside analytics service receives them. Creators see aggregated statistics about their own games.', '分析：游玩统计由我们在自己的托管环境中计算，不会发送给任何外部分析服务。创作者可以看到其游戏的汇总统计。')}</li>
          <li>{t('Games and other players: a game you play receives your player name and a player id; your reviews and leaderboard entries show your public name.', '游戏与其他玩家：你游玩的游戏会获得你的玩家名称和玩家 ID；你的评价和排行榜记录会显示你的公开名称。')}</li>
          <li>{t('Friends: your friends see your status and, unless you hide it in your privacy settings, which game you are playing and for how long. A game you play can list your friends and their status so you can invite them. People can find you by your friend code, and by your name if you allow it.', '好友：你的好友可以看到你的状态，以及（除非你在隐私设置中隐藏）你正在玩的游戏和时长。你游玩的游戏可以列出你的好友及其状态，方便你邀请他们。别人可以通过好友码找到你，在你允许时也可以通过名字找到你。')}</li>
          <li>{t('When the law requires it, to protect people or the Service, or to a buyer if {op} or the Service is sold.', '在法律要求时、为保护他人或本服务时，或在 {op} 或本服务被出售时提供给买方。', { op })}</li>
        </ul>
      </S>
      <S h={t('How long we keep it', '保存期限')}>
        <P>{t('We keep account and gameplay data while your account is open. When you delete your account on your Account page, your email, name, saves, stats, scores and reviews are deleted at once. Purchase, payment and tax records are kept, no longer linked to your name or email, as long as the law requires, usually up to 7 years. Security logs are kept for a short time. When a game is removed from the Service, its players’ saves, stats and scores are deleted within 30 days.', '账户和游玩数据在你的账户存续期间保留。你在“账户”页面删除账户后，你的邮箱、名称、存档、统计、分数和评价会立即删除。购买、支付和税务记录会保留，但不再与你的名称或邮箱关联，保留期限按法律要求，通常最长 7 年。安全日志仅短期保留。游戏从本服务中移除后，其玩家的存档、统计和分数会在 30 天内删除。')}</P>
        <P>{t('Chat messages are deleted {days} days after they are sent, and at once when you or the friend you chatted with deletes their account. Your friends, friend requests, blocks and invites are deleted with your account. Reports about abuse are kept so we can act on them.', '聊天消息在发送 {days} 天后删除；你或与你聊天的好友删除账户时会立即删除。你的好友、好友请求、屏蔽记录和邀请会随你的账户一并删除。关于滥用的举报会被保留，以便我们处理。', { days: Math.max(7, Number(s.dm_keep_days) || 365) })}</P>
      </S>
      <S h={t('Your rights', '你的权利')}>
        <P>{t('Depending on where you live, you can ask to see, correct, export or delete your information, or object to how we use it. You can delete your account yourself on your Account page. Send other privacy requests to {email}. We may need to confirm it is you, and we will answer within the time the law sets. You can also complain to your local data protection authority.', '根据你所在地区的法律，你可以要求查看、更正、导出或删除你的信息，或反对我们使用这些信息的方式。你可以在“账户”页面自行删除账户。其他隐私请求请发送至 {email}。我们可能需要核实你的身份，并会在法律规定的期限内答复。你也可以向当地的数据保护机构投诉。', { email: legal })}</P>
      </S>
      <S h={t('Children’s privacy', '儿童隐私')}>
        <P>{t('The Service is not directed to children under 13, and we do not knowingly collect personal information from them. If we learn that a child under 13 has an account, we delete it and its data. A parent or guardian who believes this has happened can write to {email}.', '本服务并非面向 13 岁以下儿童，我们不会在知情的情况下收集其个人信息。如果我们得知有 13 岁以下儿童注册了账户，将删除该账户及其数据。父母或监护人如认为发生了此类情况，可发送邮件至 {email}。', { email: legal })}</P>
      </S>
      <S h={t('Where it is processed', '数据处理地点')}>
        <P>{t('{op} is based in the United States, and our providers may process information in other countries. Where the law requires it, we use safeguards such as standard contractual clauses. We protect information with encryption in transit and access limited to those who need it.', '{op} 位于美国，我们的服务商可能在其他国家处理信息。在法律要求时，我们会采取标准合同条款等保障措施。我们通过传输加密和仅限必要人员访问来保护信息。', { op })}</P>
      </S>
      <S h={t('Changes and contact', '变更与联系方式')}>
        <P>{t('We may update this policy. The effective date above shows the current version, and we will tell you about important changes. Questions and requests: {email}.', '我们可能会更新本政策。页首的生效日期显示当前版本，重要变更我们会通知你。问题与请求请发送至：{email}。', { email: legal })}</P>
      </S>
    </>,
    cookies: <>
      <S h={t('Cookies', 'Cookie')}>
        <P>{t('{brand} is operated by {op}. We use only the cookies the site needs to work: one that keeps you signed in, one that remembers your language so pages we send are in it, one that lets a game you opened know it may run for you, and, when you play without an account, one that keeps your guest progress in this browser. There are no advertising or tracking cookies.', '{brand} 由 {op} 运营。我们只使用网站运行所必需的 Cookie：一个用于保持登录状态，一个用于记住你的语言以便我们发送的页面使用该语言，一个让你打开的游戏确认可以为你运行，以及在你不登录游玩时，一个在当前浏览器中保存你的访客进度。没有广告或追踪 Cookie。', { brand, op })}</P>
      </S>
      <S h={t('Stored in your browser', '保存在浏览器中的信息')}>
        <p>{t('Some choices are kept in this browser only and never sent to us:', '有些选择只保存在当前浏览器中，从不发送给我们：')}</p>
        <ul>
          <li>{t('Whether visual effects are on or off, and whether they failed on this device during this visit.', '视觉特效的开关状态，以及本次访问中特效是否在此设备上出错。')}</li>
          <li>{t('Games you played recently, games you have seen in the discovery queue, and when you last visited, so the store can say what is new.', '最近玩过的游戏、在探索队列中看过的游戏，以及你上次来访的时间，以便商店提示新内容。')}</li>
        </ul>
        <p>{t('Clearing your browser\'s site data removes all of it. Games may keep their own data in your browser; that belongs to each game.', '清除浏览器的网站数据即可将其全部删除。游戏可能会在你的浏览器中保存自己的数据，这些数据归各游戏所有。')}</p>
        <P>{t('Questions: {email}.', '如有疑问：{email}。', { email: legal })}</P>
      </S>
    </>,
    refunds: <>
      <S h={t('When you can get a refund', '可以退款的情形')}>
        <P>{t('Games on {brand} are sold by their creators, and paid to the creator’s Stripe account; {op}, which runs {brand}, handles refunds for them under this policy. Only games can be refunded; build skills cannot. You can refund a game yourself, and it is refunded at once, if all of these are true:', '{brand} 上的游戏由其创作者销售，款项付到创作者的 Stripe 账户；运营 {brand} 的 {op} 会代创作者按本政策处理退款。只有游戏可以退款，构建技能不可退款。同时满足以下所有条件时，你可以自行为游戏退款，并立即退款：', { brand, op })}</P>
        <ul>
          <li>{hours === 24 ? t('you bought it less than 1 day (24 hours) ago,', '购买时间不足 1 天（24 小时）；') : t('you bought it less than {hours} hours ago,', '购买时间不足 {hours} 小时；', { hours })}</li>
          <li>{t('you have played it for less than {minutes} minutes in total, free trial included, and', '累计游玩时间（包括免费试玩）不足 {minutes} 分钟；并且', { minutes })}</li>
          <li>{t('you have not refunded this game before: a game refunded once and bought again cannot be refunded a second time.', '你此前没有为这款游戏退过款：退款后再次购买的游戏不能再次退款。')}</li>
        </ul>
        <P>{t('While signed in, press Refund on the game’s page or under Purchases and refunds (in your Library and the account menu). No reason is needed. {brand} checks these rules itself: when a purchase does not meet them, the Refund button is greyed out and the reasons are listed next to it.', '登录后，在游戏页面或“购买记录与退款”（位于游戏库和账户菜单中）点击“退款”即可，无需说明理由。{brand} 会自行核对上述规则：购买不符合条件时，“退款”按钮会变灰，并在旁边列出原因。', { brand })}</P>
        <P>{t('You get back the full price you paid, through Stripe, to the card or account you paid with, and the game leaves your library. It usually takes 5 to 10 business days to show up on your statement, depending on your bank. Payment fees are never taken from your refund. In rare cases Stripe takes a few days longer to send a refund; you keep the full amount either way.', '你将通过 Stripe 原路获得全额退款，退回到你付款时使用的银行卡或账户，该游戏会从你的游戏库中移除。款项通常需要 5 到 10 个工作日到账，具体取决于你的银行。退款不会扣除任何支付手续费。少数情况下 Stripe 发出退款需要多花几天，但无论如何你都会拿回全额。')}</P>
        <P>{t('Play time is measured by {brand}, not by the game: each session counts from the moment it starts until the page showing the game last checked in, which it does every 30 seconds while the game is open.', '游玩时间由 {brand} 计算，而不是由游戏计算：每次游玩从开始的那一刻算起，直到显示游戏的页面最后一次报到为止；游戏打开期间，页面每 30 秒报到一次。', { brand })}</P>
      </S>
      <S h={t('Refunds the platform reviews', '由平台审核的退款')}>
        {limitN > 0 && <P>{t('To keep refunds fair to creators, an account that refunds {count} games within {days} days loses self-service refunds. From then on its refunds are requests that {brand} reviews.', '为了对创作者公平，在 {days} 天内退款达 {count} 款游戏的账户将失去自助退款权限。此后该账户的退款将作为申请，由 {brand} 审核。', { count: limitN, days: limitDays, brand })}</P>}
        <P>{t('A refund also becomes a request when {brand} cannot confirm how long the game was played. A request is judged by when you made it, usually within 2 business days, and we email you the decision. You keep the game while it is open.', '当 {brand} 无法确认游戏的游玩时长时，退款也会转为申请。申请按你提交的时间判断，通常在 2 个工作日内处理，我们会通过邮件告知结果。申请处理期间，你可以继续保留该游戏。', { brand })}</P>
      </S>
      <S h={t('When purchases are final', '不予退款的情形')}>
        <P>{t('Once {hours} hours have passed or you have played for {minutes} minutes, the purchase is final and is not refunded, except where the law requires a refund, for example if a game you bought does not work and cannot be fixed. If that happens, write to {email} and tell us which game and what went wrong.', '购买超过 {hours} 小时，或游玩已达 {minutes} 分钟后，购买即为最终交易，不予退款，法律要求退款的情形除外（例如你购买的游戏无法运行且无法修复）。如遇此情况，请发送邮件至 {email}，说明是哪款游戏以及出现了什么问题。', { hours, minutes, email: support })}</P>
        <P>{t('Virtual items, in-game currency and progress are not refunded on their own, unless the law requires it.', '除非法律另有规定，虚拟物品、游戏内货币和进度不单独退款。')}</P>
        <P>{t('Games bought as a gift for a friend are non-refundable. Gifts are only possible between friends, the game goes to your friend the moment you pay, and before paying you confirm that neither you nor your friend can refund it.', '为好友购买的礼物游戏不可退款。只有好友之间才能赠送；付款后游戏立即归好友所有，你在付款前确认你和好友都不能为其退款。')}</P>
        <P>{t('Build skills bought in the Creator Store are non-refundable. A skill shows in full the moment you pay, so the purchase is final: neither you nor support can refund it. Only games can be refunded, under the rules above.', '在创作者商店购买的构建技能不可退款。技能在付款后立即完整显示，因此购买即为最终交易：你和客服都无法为其退款。只有游戏可以按上述规则退款。')}</P>
      </S>
      <S h={t('Disputes with your bank', '向银行发起争议')}>
        <P>{t('If something is wrong with a purchase, use Refund or write to {email} first: it is quicker than a dispute. If you dispute a payment with your bank instead, what you bought leaves your library while the dispute is open. It comes back if the dispute is decided for the creator, and stays gone if it is decided for you.', '如果购买出现问题，请先使用“退款”或发送邮件至 {email}：这比发起争议更快。如果你改为向银行对付款发起争议，争议处理期间，你购买的内容会从你的游戏库中移除。如果争议判定有利于创作者，内容会恢复；如果判定有利于你，内容将不再恢复。', { email: support })}</P>
      </S>
      <S h={t('The right to cancel (EU and UK)', '撤销权（欧盟和英国）')}>
        <P>{t('EU and UK law usually gives 14 days to cancel an online purchase. Games and build skills are digital content you get as soon as you pay, so before paying you tick a box to ask for immediate access and confirm that you lose that 14-day right. For a game, the refund described above still applies; a build skill is non-refundable.', '欧盟和英国法律通常给予网购 14 天的撤销期。游戏和构建技能都属于付款后即可获得的数字内容，因此你在付款前勾选确认要求立即获得访问权限，并确认放弃这 14 天的撤销权。游戏仍适用上述退款规则；构建技能不可退款。')}</P>
      </S>
      <S h={t('Your rights', '你的权利')}>
        <p>{t('Nothing here limits the rights consumer law gives you where you live.', '本政策不限制你所在地区消费者保护法赋予你的任何权利。')}</p>
      </S>
    </>,
  };

  return <LegalFrame doc={doc} brand={brand}>{body[doc]}</LegalFrame>;
}

export function LegalSkeleton({ doc, brand }: { doc: LegalDoc; brand?: string }) {
  return (
    <LegalFrame doc={doc} brand={brand || DEFAULT_BRAND} pending>
      {[0, 1, 2].map((n) => (
        <section className="hc-col" style={{ gap: 12 }} key={n}>
          <h2 className="hc-display"><SkT w="min(260px, 70%)" /></h2>
          <SkText lines={n === 0 ? 3 : 4} />
        </section>
      ))}
    </LegalFrame>
  );
}

function LegalFrame({ doc, brand, pending, children }: { doc: LegalDoc; brand: string; pending?: boolean; children: ReactNode }) {
  const isPlay = currentSite() === 'play', op = OPERATOR.name, state = OPERATOR.jurisdiction;

  return (
    <div className="hc-col" style={{ gap: isPlay ? 'var(--section-gap)' : 28 }} aria-busy={pending}>
      {isPlay ? (
        <section className="pl-hero">
          <h1 className="hc-display">{legalTitle(doc)}</h1>
          <p>{t('Effective date: {date}', '生效日期：{date}', { date: EFFECTIVE[doc] })} · {linked(t('{brand} is developed and operated by {op}, a {state} limited liability company (horylo.com).', '{brand} 由 {op}（一家 {state} 州有限责任公司，horylo.com）开发和运营。', { brand, op, state }))}</p>
        </section>
      ) : (
        <div className="ap-head">
          <div>
            <h1>{legalTitle(doc)}</h1>
            <p>{t('Effective date: {date}', '生效日期：{date}', { date: EFFECTIVE[doc] })} · {linked(t('{brand} is developed and operated by {op}, a {state} limited liability company (horylo.com).', '{brand} 由 {op}（一家 {state} 州有限责任公司，horylo.com）开发和运营。', { brand, op, state }))}</p>
          </div>
        </div>
      )}

      <div className="pl-legal">
        <nav aria-label={t('Legal', '法律信息')}>
          {LEGAL_DOCS.map((d) => (
            <Link key={d} to={`/legal/${d}`} aria-current={d === doc ? 'page' : undefined}>
              {legalTitle(d)}
            </Link>
          ))}
        </nav>
        <article className="pl-prose">{children}</article>
      </div>
    </div>
  );
}
