// The text of the legal pages (/legal/...), in English, which prevails. Each other site language has a faithful
// translation in web/src/legal/<lang>.ts with the same sections, paragraphs, lists and rows (tests/legal-i18n.mjs):
// change every translation in the same commit as the English. The pages tell readers the English prevails
// (web/src/pages/Legal.tsx). Plain data with no t() calls, so the translation scanner leaves it alone.
//
// The model these texts describe (the owner's Payment & Creator Payout Architecture v7.5, docs/payments-gbp.md): Horylo
// LLC is the seller of record for every purchase on HearthCade. Every price, order, refund, earning and withdrawal is in
// pounds sterling (GBP). It takes payments on its own merchant account (no marketplace split accounts), with adaptive
// local-currency pricing at checkout, keeps one commission (15%, 8% for Open Implementation games) that covers payment
// processing and payout fees, and pays creators the royalties it owes them from its own GBP funds through a licensed
// business payout provider. Explicit sexual content, gambling and cash-out are never allowed, which keeps the catalogue
// inside our payment and payout providers' rules (src/content-check.js and src/release-gate.ts enforce the rule).
//
// Numbers that the admin console controls (fees, refund window) come in through LegalVars, so the pages always match
// what the site does. Change EFFECTIVE in Legal.tsx when a text changes in a meaningful way.

import { LEGAL_DOCS, type LegalDoc } from './legal-docs.ts';
export { LEGAL_DOCS, type LegalDoc };

export type Block = string | { list: string[] } | { rows: [string, string][] };
export interface Section { h: string; body: Block[] }

export interface LegalVars {
  brand: string;
  /** the operator's legal name, its state and mailing address */
  op: string; state: string; address: string;
  support: string; legal: string;
  /** platform fee on a game sale, on a game sold with Open Implementation, and on a build skill, in percent */
  cut: number; openCut: number; skillPct: number;
  /** self-service refund window and play limit */
  hours: number; minutes: number;
  /** refunds that turn self-service refunds into reviewed requests (0 = no limit) */
  limitN: number; limitDays: number;
  /** days chat messages are kept */
  chatDays: number;
  /** creator payouts: lowest withdrawal in GBP (pounds), and days before a sale's earnings become available */
  payoutMin: number; holdDays: number;
  /** where creator payouts are open: country names in the page language, already joined into a list */
  payoutCountries: string;
  /** the currencies creators can be paid in (setting payout_recipient_currencies), ISO codes already joined into a list */
  payoutCurrencies: string;
  /** the designated copyright agent as registered with the US Copyright Office: name, phone and registration number */
  agent: string; agentPhone: string; dmcaReg: string;
}

export function legalText(doc: LegalDoc, v: LegalVars): Section[] {
  const { brand, op, state, address, support, legal, cut, openCut, skillPct, hours, minutes, limitN, limitDays, chatDays, payoutMin, holdDays, payoutCountries, payoutCurrencies, agent, agentPhone, dmcaReg } = v;
  const minGbp = `£${Number.isInteger(payoutMin) ? payoutMin : payoutMin.toFixed(2)}`, hold = `${holdDays} day${holdDays === 1 ? '' : 's'}`;
  const window = hours % 24 === 0 ? `${hours / 24} day${hours === 24 ? '' : 's'} (${hours} hours)` : `${hours} hours`;
  const share = 100 - cut, openShare = 100 - openCut, skillShare = 100 - skillPct;

  switch (doc) {
    case 'terms': return [
      { h: '1. Who we are and what these Terms cover', body: [
        `These Terms of Service govern your use of ${brand}, including its website, installed apps, game player, creator console, publishing tools, APIs and related features (the "Service"). ${brand} is operated by ${op}, a ${state} limited liability company in the United States ("${brand}", "we", "us"). By creating an account or using the Service you agree to these Terms. ${brand} is strictly for individual natural-person players and creators acting in their own personal capacity—including free games, paid games, creator licenses, creator payouts and tax reporting. Companies, enterprises, businesses and other organisations or legal entities are not supported and may not hold accounts, purchase creator licenses or publish games on ${brand}.`,
        `Purchases are also governed by the Digital Purchase Terms and the Refund Policy. Creators who sell on ${brand} also accept the Creator Distribution Agreement and the Creator Earnings and Payout Policy. The Content and Acceptable Use Policy applies to everyone. The Privacy Policy explains how we handle personal information. Mandatory consumer law where you live prevails over anything in these documents that conflicts with it.`,
      ] },
      { h: '2. Accounts and age limits', body: [
        'You must be at least 13 years old to use the Service, and older where the law where you live sets a higher minimum age. If you are under the age of majority where you live, a parent or guardian must agree to these Terms for you. Games rated 18+ may be opened only by users aged 18 or over.',
        `All creators on ${brand}—whether creating or publishing free games or paid games, purchasing a creator license, selling games or build skills, receiving payouts or submitting tax documentation—must be individual natural persons aged 18 or over (or the age of majority where they live) acting in their own personal capacity. Companies, enterprises, businesses and other organisations or legal entities are not supported and are not eligible for accounts, creator licenses or publishing. Individual creators may collaborate with other individual account holders on a shared project, with the individual project owner remaining the sole payee. Self-employed individuals and sole proprietors count as individuals only when they register, contract, complete tax forms (Form W-9 as an individual or sole proprietor using their own SSN or ITIN, or Form W-8BEN) and receive payouts in their own legal name; single-member LLCs, companies, studios and other entities are not eligible, even when one person owns them.`,
        'Give accurate account details, keep your sign-in safe, and tell us at once if you think someone else is using your account. You are responsible for what you, and the tools and AI agents you authorise, do under your account. An automated agent cannot accept a contract for you unless you actually gave it that authority. Do not sell, rent or transfer accounts.',
      ] },
      { h: '3. What the Service is', body: [
        `${brand} distributes independently made web games that run in a browser. Creators keep their intellectual property and grant us the right to distribute their games. For every purchase made through ${brand}'s checkout, ${op} is the seller and merchant of record: we enter into the purchase contract with you, take the payment, deliver the game, and handle support, refunds and payment disputes. The creator named on a listing is the game's developer, not the seller.`,
        `We are not a bank, a wallet, an escrow or a money-transfer service. ${brand} has no stored-value balance that players can top up, withdraw or send to other people, and it offers no tips, donations, crowdfunding or payments between users. A gift is a game bought for a named friend, not a gift card, credit or stored value. Virtual items, in-game currency, scores and progress have no cash value, cannot be exchanged for money or traded, and are not your property.`,
        'Games run in the browser, including inside our installed web apps, as each listing says. Each listing says what devices, connection and account a game needs. We do not promise offline play or support for devices a listing does not name.',
      ] },
      { h: '4. Licences and intellectual property', body: [
        'We give you a limited, personal, non-exclusive, non-transferable right to use the Service and the games you can access, for their intended purpose. Buying a game gives you a licence to play it, not ownership of the game. Do not resell access, redistribute games, get around technical protections or extract protected assets, except where the law allows it regardless of this restriction.',
        `You keep the rights to what you create or upload: games, files, listings, screenshots, reviews and your display name. You give ${op} a worldwide, non-exclusive, royalty-free licence to host, store, copy, run, verify, scan, display and transmit that material as needed to operate, secure and promote the Service. Commercial distribution of games is governed by the Creator Distribution Agreement. The licence lasts while the material is on the Service, and afterwards for backups and for players who already bought a game.`,
      ] },
      { h: '5. Acceptable use', body: [
        'Follow the Content and Acceptable Use Policy. Do not cheat, exploit bugs, attack or overload the Service, scrape it, reach accounts or data that are not yours, upload malware, infringe rights, harass people, commit fraud, abuse payments, refunds, free trials, coupons or referrals, or get around age, region, verification or security controls. Automated access is allowed only through our documented interfaces and limits. Do not use bots to manipulate ratings, rankings, leaderboards, sales or creator earnings.',
      ] },
      { h: '6. Changes to the Service, suspension and termination', body: [
        'We may update features, fix defects and end free or experimental features. We will not use this to take away games you bought; where continued access becomes impossible we will offer the remedies the law requires, such as a refund. If we remove or take down a game for a serious rule violation or buyer harm, eligible buyers of the last 60 days (including gift purchases) are refunded as set out in the Digital Purchase Terms and Refund Policy.',
        'You can stop using the Service and delete your account at any time. We may suspend or close an account, or remove content, for a serious breach of these Terms, unlawful conduct, fraud, a security risk or when the law requires it. Where we can, we tell you why and how to appeal. Closing an account does not cancel valid refunds, amounts we owe creators, or statutory rights. Some records must be kept for tax, legal, fraud-prevention and dispute purposes.',
      ] },
      { h: '7. Third-party services', body: [
        'The Service relies on outside providers for hosting, payment processing, identity and tax verification, and payouts to creators; the Privacy Policy describes them. Their own terms apply to their services. We remain responsible for our own obligations to you. A link to another site, or a game that talks to one, is not an endorsement.',
      ] },
      { h: '8. Where the Service is available', body: [
        `${brand} is operated from the United States. You may not use the Service if you are located in, ordinarily resident in or a citizen of a country or region that is under comprehensive sanctions or that our payment provider does not serve, which today means Cuba, Iran, North Korea and Syria, and the Crimea, Donetsk and Luhansk regions of Ukraine, or if you are named on, or owned or controlled by someone named on, a United States, United Kingdom, European Union or United Nations sanctions or restricted-party list (such as the US Commerce Department's Entity List and Denied Persons List), and you may not use it to deal with such a person. We may limit purchases, paid features or creator payouts by country where the law, sanctions or our payment and payout providers require it; where a limit applies, we tell you before you pay or set up payouts. Do not use false details, another person's account or a network tool to get around these limits.`,
        `Paid purchases are open everywhere the first paragraph of this section and the law allow. Creators can be paid if they are resident in: ${payoutCountries}. We open or close payout countries as our payout provider and the law allow; this list always shows where we pay today.`,
      ] },
      { h: '9. Warranties and liability', body: [
        'To the extent the law allows, free and experimental features are provided as available, without implied warranties beyond those that cannot be excluded. We do not promise that the Service will be uninterrupted or that every game will be free of errors. Nothing here excludes statutory guarantees about the quality or conformity of digital content you buy, or remedies that cannot be waived.',
        `To the extent the law allows, neither party is liable for indirect or consequential losses that were not reasonably foreseeable. For creators, our total liability in any 12 months is limited to the greater of GBP 100 or what you paid us for the affected service in that period, except for amounts we owe, refunds the law requires, and liability that cannot be limited. Nothing in these Terms limits liability for fraud, wilful misconduct, or death or personal injury caused by negligence.`,
      ] },
      { h: '10. Changes, governing law and disputes', body: [
        'We will publish the effective date of each version and give reasonable notice before material changes take effect. Changes apply to the future: they do not reduce what creators have already earned or what you have already bought. If you do not accept a change, you can stop using the affected services.',
        `These Terms are governed by the laws of ${state} and applicable United States federal law, but you keep the mandatory consumer protections of the country where you live. Please contact ${support} first so we can try to resolve a problem. Creator disputes go to the competent courts in ${state} unless the law requires otherwise. Consumers keep their access to local courts, consumer authorities and alternative dispute resolution. We do not impose mandatory arbitration or a class-action waiver.`,
        `If a provision is unenforceable, the rest still applies. Not enforcing a right is not a waiver. You may not assign your account or these Terms without our permission. We may transfer the Service to a successor only if your rights are preserved. Contact: ${support} · ${op}, ${address}.`,
      ] },
    ];

    case 'purchases': return [
      { h: '1. Who sells to you', body: [
        `Everything you buy through ${brand}'s checkout is sold by ${op}: games, games bought as gifts, build skills and creator licenses. We license games from their creators and grant you access in our own name. The creator shown on a listing is the developer, not a separate merchant. ${op} is responsible for processing your order, delivering what you bought, customer support, refunds, payment disputes and the transaction taxes it is legally responsible for. Our payment provider processes the payment; it is not the seller.`,
        'Each listing describes the game, the devices it supports, whether it needs a connection or an account, and other material conditions. Please read them before buying. Your order is confirmed when the payment succeeds and we show a confirmation; returning to our site from the payment page is not confirmation on its own. Some payment methods take longer to confirm. We may decline or cancel an order before it is confirmed where the payment appears fraudulent or unauthorised, where the law or sanctions do not allow the sale, or where the item is not offered where you are. If we cannot deliver a paid order, or cancel one after taking payment, we refund it in full. If the card issuer later reports a payment as possibly fraudulent, we may refund it in full, which ends access from that purchase.',
      ] },
      { h: '2. Prices, currencies and payment fees', body: [
        `Prices on ${brand} are set in pounds sterling (GBP). Where available, checkout lets you pay in your local currency. The exchange rate for that is set by our payment provider and includes its conversion charge, so the local amount can differ from a conversion at the market rate; that charge belongs to the provider and is not part of our price.`,
        'Before you pay, checkout shows the total and currency you will be charged, including any tax and charges we must disclose. Where checkout offers the choice, you can pay in pounds. Your bank or card issuer may charge its own fees under its own terms; they are not part of our price. Available currencies and payment methods depend on the purchase and on where you are.',
        'Your order, its price and any refund are recorded in GBP at the amounts confirmed at checkout. Changing our payment provider never changes what you already bought.',
      ] },
      { h: '3. Taxes, discounts and errors', body: [
        'Where we are registered or required to collect sales tax, VAT or GST for your location, we calculate it at checkout and show it before you pay. Where a price is shown including tax, the tax is part of that price and your receipt shows it. Discounts, sales and coupons follow the conditions shown with them, such as their dates, the items they cover and how often they can be used. They have no cash value, cannot be exchanged, sold or transferred, and end when stated. We may cancel a code obtained or used against its conditions or these Terms. We may correct an obvious pricing or technical error before an order is accepted. We never raise the amount of a confirmed charge without asking you again.',
      ] },
      { h: '4. What you get', body: [
        'A game purchase gives you the licence described in the Terms of Service and on the listing, tied to your account. It is not ownership of the game\'s code or assets. Free trials, where offered, let you try part of a game before buying, under the limits shown on the game\'s page; trial time does not create a paid licence. For a paid game, submitting a rating or review requires purchasing the game and meeting the qualifying play requirement, not merely playing a free trial; if you later receive a refund, any review you already posted remains published unless it breaks our rules. A creator taking a game off sale (or a minor, fixable issue) does not take it away from people who bought it. If we remove or take down a game for a serious violation or buyer harm, eligible purchases made within the last 60 days—including games bought as gifts—are refunded to the original buyer\'s payment method (unless the buyer\'s account was suspended for breaking our rules, or the payment is already under a bank dispute); for a gift, we notify both the gift buyer and the recipient. If legal, security or technical reasons otherwise make a game unavailable, we tell you where we can and provide the remedies the law requires.',
        'A game bought as a gift goes to your friend the moment you pay. Gifts can only be sent between friends, are always a specific game, and are never a gift card, credit or stored value. A build skill is written guidance about how a game was built, never source code, and is shown in full the moment you pay. Creating and publishing free games and sharing free build skills require no creator license. A creator license is available only to individual natural-person creators acting in their own personal capacity (not companies, enterprises or organisations); for the period shown when it is bought, it lets its holder sell paid games (including publishing or updating paid games and running sales, free trials, discount codes, keys or bundles), sell paid build skills, use the Creator AI Assistant, access earnings and payouts, invite team members to projects, and host game jams and festivals. When a time-limited creator license ends, existing live games stay live, free games remain available to publish and manage, and creators with existing earnings or payout history keep access to view and withdraw what they already earned. Before checkout, the buyer of a creator license declares that they are an individual (including a self-employed person or sole proprietor) who can complete Form W-9 or Form W-8BEN in their own legal name, and the country they live in; we keep that declaration. Where payouts are not available in that country we advise against buying a license, because earnings could not be withdrawn, and except where the law requires it a license is not refunded for that reason or because the declaration was untrue.',
      ] },
      { h: '5. The right to cancel', body: [
        'Where the law gives you a period to cancel an online purchase (in the EU and UK usually 14 days), you keep that right unless a legal exception applies. Games, gifts and build skills are digital content supplied at once: before you pay, you tick a separate box asking for immediate access and confirming that you understand you then lose the right to cancel. That box is never pre-ticked, and accepting these Terms does not count as that request. For games, our own Refund Policy still applies.',
      ] },
      { h: '6. Support and refunds', body: [
        `Contact ${support}, or use Purchases and refunds in your account. As the seller, we handle purchase issues, support, refunds and payment disputes directly, and reach out to the creator ourselves if technical help is needed. Refunds go back to the original payment method in the original payment currency, through our payment provider's refund process. A later change in exchange rates does not change the amount of your original purchase. See the Refund Policy.`,
      ] },
    ];

    case 'refunds': return [
      { h: '1. Refunding a game yourself', body: [
        `Games on ${brand} are sold by ${op}, which handles refunds. You can submit a self-service refund for a game if all of the following apply:`,
        { list: [
          `you bought it less than ${window} ago,`,
          `you have played it for less than ${minutes} minutes in total, free trial included, and`,
          'you have not refunded this game before: a game refunded once and bought again cannot be refunded a second time.',
        ] },
        `While signed in, press Refund on the game's page or under Purchases and refunds. No reason is needed. ${brand} checks these rules itself: when a purchase does not meet them, the Refund button is greyed out and the reasons are listed next to it. Play time is measured by ${brand}, not by the game: each session counts from the moment it starts until the page showing the game last checked in, which it does every 30 seconds while the game is open.`,
        `We submit an approved refund to our payment provider for the full amount you paid, using the original payment method and currency where possible. A refund can remain pending while the provider processes it. When a full refund succeeds, access from that purchase ends; a partial refund leaves your access in place. Any review you already posted for the game remains published unless it breaks our Content and Acceptable Use Policy (while free-trial-only players cannot review paid games without purchasing them). Your bank may take additional time to post it. We deduct no payment fees from your refund. If the refund fails or does not arrive, contact ${support}.`,
      ] },
      { h: '2. Refunds we review', body: [
        ...(limitN > 0 ? [`To keep refunds fair, an account that refunds ${limitN} games within ${limitDays} days (including across closed and reopened accounts matched by abuse-prevention hashes) loses self-service refunds. From then on its refunds are requests that ${brand} reviews.`] : []),
        `A refund also needs review when ${brand} cannot confirm how long a game was played. We judge the request based on when you submitted it and email you our decision. You keep access while we review your request. For exceptional cases and statutory claims, contact ${support}.`,
      ] },
      { h: '3. Games that do not work, and your statutory rights', body: [
        `If you cannot access a game you bought, it is materially different from its description, or it has a defect that makes it unusable, write to ${support} or open a purchase help request from Purchases in your account and tell us which game and what went wrong. Depending on the law where you live, you may be entitled to a repair, a replacement, a price reduction or a refund. Our platform handles your request directly with no waiting period to contact the creator first; if developer help is needed for a technical issue, we contact the creator ourselves and follow up with you.`,
        'EU and UK law usually gives 14 days to cancel an online purchase. Games, gifts and build skills are digital content you receive as soon as you pay, so before paying you tick a box asking for immediate access and confirming that you lose that 14-day right. For a game, the refund described above still applies. Nothing in this policy limits the rights consumer law gives you where you live, including rights about defective or undelivered content and unauthorised payments.',
      ] },
      { h: '4. Purchases that are final', body: [
        `Once ${window} have passed or you have played for ${minutes} minutes, a game purchase is final except where the law requires a refund or we decide otherwise under section 2.`,
        'Games bought as a gift for a friend are not eligible for voluntary buyer refunds: the game goes to your friend the moment you pay, and before paying you confirm that neither of you can cancel or request a voluntary refund. However, if we remove or take down a game for a serious violation or buyer harm, our 60-day takedown refunds include gift purchases made within 60 days before the takedown: we refund the gift buyer to their original payment method (unless the gift buyer\'s account was suspended for breaking our rules, or the payment is under a bank dispute) and notify both the gift buyer and the recipient. Build skills are non-refundable: a skill is shown in full the moment you pay. Creator licenses are refunded where the law requires it; write to support if something went wrong. Virtual items, in-game currency and progress are not refunded on their own unless the law requires it. Before buying a creator license you complete a declaration: that you are an individual (including a self-employed person or sole proprietor) who can complete Form W-9 or Form W-8BEN in your own legal name, and the country you live in. If payouts are not available in that country we advise against buying one. Except where the law requires it, a license is not refunded because you cannot withdraw earnings when your declaration was untrue or payouts are not available in your country.',
      ] },
      { h: '5. Payment currency', body: [
        'Refunds are made to the original payment method and in the original payment currency where possible. If you paid in your local currency at checkout, our payment provider returns the money in that currency using its refund process for the original conversion. We do not recalculate a refund using a newer exchange rate or our settlement currency. Your bank\'s posting times and any fees your card issuer charged on its own are outside our control.',
      ] },
      { h: '6. Disputes with your bank', body: [
        `If something is wrong with a purchase, use Refund or write to ${support} first: it is quicker than a dispute. If you dispute a payment with your bank instead, you keep access to what you bought while the dispute is open, though self-service refunds for that purchase are paused. Access continues if the dispute is decided in our favour, and ends if the dispute is decided in yours. If a dispute is decided in your favour for only part of the price, it settles that purchase: we make no further refund of the rest, including if we later remove the game. We may look into repeated deliberate refund or dispute abuse, but we never deny a right the law gives you because of it.`,
      ] },
    ];

    case 'content': return [
      { h: '1. Where this policy applies', body: [
        `${brand} welcomes independent games, including AI-assisted games and non-pornographic mature themes. This policy applies to everything on the Service: games and their updates, listings, covers, screenshots, trailers, reviews, messages, links, downloadable files and anything a game generates while it runs. It applies to free and paid games alike. A content warning, an age gate, a free listing or an external link never makes prohibited content acceptable.`,
      ] },
      { h: '2. Mature themes and sexual content', body: [
        'Non-sexual mature themes, fantasy or realistic combat, horror, strong language and non-exploitative romance are allowed when the game declares them accurately. Games whose declared content reaches 18+ are labelled 18+, their covers are blurred, and players confirm their age before playing. Non-sexual nudity in a legitimate narrative, artistic or educational context must be declared and is reviewed; it must not be pornographic or meant mainly to arouse.',
        'Never allowed, declared or not, paid or free:',
        { list: [
          'pornography, explicit sexual activity, and interactive sexual content meant for sexual gratification;',
          'sexual services or solicitation, including links to them;',
          'non-consensual or exploitative sexual content, and sexual content involving real, identifiable people;',
          'any sexualisation of minors or of characters presented as children, including fictional, drawn or AI-generated material.',
        ] },
      ] },
      { h: '3. Gambling, prizes and money', body: [
        `Not allowed: gambling, betting and wagering; lotteries and sweepstakes; real-money games of chance or skill; selling chips, spins or coins for casino-style games; randomised rewards that players pay real money for; and, except for official events operated by ${brand} as described below, any contest, game jam, festival, challenge or leaderboard that charges a fee to enter or awards, offers or promises cash, gift cards, paid game redeem keys, cryptocurrency or anything else of real monetary value.`,
        `Official platform-operated skill-based Game Jams and Game Festivals conducted by ${brand} under published Official Rules are permitted, including platform-funded awards and free entry without requiring a paid creator license; no purchase or fee is ever required to enter or to claim or receive an official award. A cash award is paid by us directly to the winner's own account after identity, tax and payment checks. It is not a royalty or a sale, is never added to creator earnings or to any balance on ${brand}, and cannot be withdrawn, transferred or spent there. Creator-hosted and community jams or festivals must remain strictly free to enter and must not offer or promise cash, gift cards, paid game redeem keys, cryptocurrency or anything else of real monetary value, whether on or off the Service; they may offer only non-monetary community recognition such as badges, custom criteria and featured collections. Entries submitted to a game jam must be free games and must remain free until voting ends; after voting ends, a creator with an active creator license may set a paid price for the game (existing players keep access for free). Store showcase festivals may include both free and paid games.`,
        'Games must not offer cash-out, stored value, currency or items that can be traded or sold for real money, crypto speculation, or sales of virtual items outside the game\'s own fictional economy. Ordinary in-game rewards, loot and progress with no monetary value are fine, including fictional card or dice mechanics that nothing of value can be bought for or won from.',
      ] },
      { h: '4. Other prohibited content and conduct', body: [
        { list: [
          'illegal content, threats, targeted harassment, hate against protected groups, and promotion of real-world violence, extremism, self-harm or suicide;',
          'infringement of copyright, trademarks or likeness, impersonation, misleading listings and copies of other creators\' games;',
          'privacy violations, doxxing and collecting personal data, passwords or payment details through a game;',
          'malware, spyware, crypto-mining, hidden downloads, unauthorised network access and attempts to escape the game sandbox;',
          'manipulating reviews, sales, rankings, achievements or leaderboards, submitting reviews on paid games without purchasing them (free-trial-only users cannot review paid games), coupon or referral abuse, fake orders, self-purchases meant to move money, and misleading payout requests;',
          'selling regulated or prohibited goods or services through games or links; taking payments, tips, donations or crowdfunding inside a game or through links, outside the platform\'s checkout; and selling in-game currency or items for real money.',
        ] },
      ] },
      { h: '5. AI-generated content and declarations', body: [
        'AI-assisted creation is welcome. The creator stays responsible for what the game contains or generates, including rights in its assets. Declare content descriptors, languages, devices and other metadata accurately, and update them when a new version changes them. A game that generates content while it runs needs safeguards that keep it within this policy.',
      ] },
      { h: '6. Review, reports and appeals', body: [
        `Every version is checked automatically before it goes live: it is played in a test browser, compared with its declared content, and refused if it breaks this policy. Admins can review, delist or remove games, restrict features, suspend sales or accounts, keep evidence and report to authorities where the law requires. Measures are proportionate; if there is imminent harm or a legal order, we may act without notice.`,
        `Report a game with "Report this game" on its page, or write to ${legal} with where the content is and why it breaks this policy. Copyright complaints follow the Copyright Policy. Where the law requires it, we acknowledge reports, explain our decisions and let you ask for them to be reviewed by writing to ${legal}. Payout restrictions follow the Creator Distribution Agreement. They never take away earnings that are validly owed, except that when a game is taken down after a confirmed risk finding (such as fraud, using sales to move money, off-platform payments, or concealed or prohibited content), a penalty of up to 20% of its held earnings may be kept when they are released. That part is held for 30 days, during which the creator can appeal; if the appeal succeeds or we withdraw the finding, no penalty is taken and it is paid to the creator.`,
      ] },
      { h: '7. Payment providers\' rules', body: [
        'These rules are deliberately at least as strict as the rules of our payment and payout providers for the products we sell and the payments we make. If those rules change, we may restrict affected games, with notice where possible and without taking away what players already bought. Never try to route a prohibited sale through another currency, provider, donation, external link or a false description.',
      ] },
    ];

    case 'creators': return [
      { h: 'About this agreement', body: [
        `This Creator Distribution Agreement is between ${op} ("${brand}") and the individual natural person who publishes and sells games or build skills on ${brand} ("Creator"). ${brand} is strictly for individual natural-person creators across the entire platform—including creator licenses, free games, paid games, monetisation, payouts and tax reporting; companies, enterprises, businesses and other organisations or legal entities are not supported or eligible. This agreement governs how ${brand} distributes and sells Creator's games and build skills ("Products") and what it pays Creator for them. The Terms of Service, the Content and Acceptable Use Policy and the Creator Earnings and Payout Policy also apply. Creator must accept this agreement and the Creator Earnings and Payout Policy before offering a Product for sale or linking a payout method.`,
      ] },
      { h: '1. Authority and eligibility', body: [
        'Creator confirms that Creator is an individual (natural person) aged 18 or over (or the age of majority where Creator lives) acting in Creator\'s own personal capacity—not a company, enterprise, business or other organisation or legal entity—and has the authority to enter this agreement and the rights needed to distribute each Product. A self-employed individual or sole proprietor qualifies only when Creator contracts, completes tax forms (Form W-9 as an individual or sole proprietor using Creator\'s own SSN or ITIN, or Form W-8BEN) and receives payouts in Creator\'s own legal name; single-member LLCs, companies, studios and other entities are not eligible, even when one person owns them. Creator provides Creator\'s personal full legal name in Latin letters matching Creator\'s official government identity document and personal payout account, and gives accurate country and tax details. Before linking a payout method, Creator must pass identity verification and complete the required tax documentation. Where identity or bank records use a non-Latin script, we automatically transliterate the local-script name, verify consistency with the Latin legal name provided, and screen both forms alongside profile and document countries against applicable sanctions lists. Creator must not be subject to sanctions or acting on behalf of a person subject to sanctions, and must be located where our payout provider can pay and the law allows payment. Creator must keep the information current and is responsible for the individual collaborators, agents and automated publishing tools Creator authorises.',
      ] },
      { h: '2. Ownership and the rights you grant', body: [
        `Creator keeps ownership of its Products. While a Product is listed, Creator grants ${brand} a worldwide, non-exclusive licence to host, cache, test, make available, market, distribute and sell licences to the Product to players through the Service, including in our apps; to use its name, screenshots, cover and description to promote it; and to make technical adaptations needed for delivery, compatibility, security and accessibility.`,
        `${brand} may let its hosting and service providers use these rights only to provide services to it. We do not sell Creator's intellectual property, and this agreement does not allow us to train AI models on Creator's code or content. Creator remains free to publish elsewhere.`,
        'The licence survives delisting or termination only as far as needed to honour licences players already bought, resolve disputes and keep required records.',
      ] },
      { h: '3. Who sells, and who is responsible for what', body: [
        `${brand} sells licences to Products to players in its own name and for its own account, under the rights Creator grants it. The money players pay is ${brand}'s revenue, not money received or held for Creator: ${brand} is not Creator's agent or payment collector, holds no player money in trust or escrow for Creator, and transfers no money to anyone on Creator's behalf. Creator's only financial right is the royalty under this agreement. ${brand} runs the checkout, delivery, receipts, first-line customer support, transaction taxes, refunds and chargebacks. Creator supplies the Product, the rights to distribute it, accurate disclosures and reasonable technical help when ${brand} asks Creator to assist with problems players report.`,
        `Creator sets the GBP price of its Products within ${brand}'s price rules. ${brand} decides the payment currencies, methods and taxes of its own sales. Neither party may change the other's agreed compensation retroactively, including by changing a payment provider. Creator is an independent contractor, not an employee, agent or partner of ${brand}.`,
      ] },
      { h: '4. Submitting Products', body: [
        'Creator gives complete and accurate metadata: what the Product is, screenshots and description, supported devices, languages, genre and tags, content descriptors and age rating, and whether it needs a connection or an account. Creator identifies third-party components and complies with their licences. Products must follow the Content and Acceptable Use Policy and must not include hidden monetisation, their own payment collection, tips, donations, external payment links, sales of in-game currency or items for real money, undisclosed data collection or malicious code.',
        `${brand} may test, review, reject, restrict, suspend or remove Products under its published rules and the law, and explains why where it can. Approval is not a certification that a Product is lawful or of good quality.`,
      ] },
      { h: '5. Royalties', body: [
        `${op} sells Creator's Products to players on ${brand} and pays Creator a royalty on each sale. For each sale, ${brand} keeps one platform commission, and Creator's royalty is the rest of the Product's eligible sale, counted in pounds sterling (GBP) whatever currency the player paid in:`,
        { rows: [
          ['Game sales, including games bought as gifts', `Creator ${share}%, ${brand} ${cut}%`],
          ...(openCut < cut ? [['Game sales while its build skill is shared free (Open Implementation)', `Creator ${openShare}%, ${brand} ${openCut}%`] as [string, string]] : []),
          ['Build skill sales', `Creator ${skillShare}%, ${brand} ${skillPct}%`],
          ['Payment processing and payout fees', `Paid by ${brand} out of its commission`],
          ['Earnings and withdrawals', 'Pounds sterling (GBP)'],
          ['Minimum withdrawal', minGbp],
          ['Review period before earnings become available', `${hold} after successful payment`],
        ] },
        `The eligible sale, on which the royalty is calculated, is the GBP price of the Product sold after the discounts Creator funds, excluding transaction taxes; a discount or coupon funded by ${brand} does not reduce it. The commission is taken once and already includes payment processing and payout fees; they are not deducted again from Creator's earnings or withdrawals, and fees that arise after a sale never change its share. Required tax withholding is shown separately. The player's currency conversion and bank charges do not reduce Creator earnings. Creator licenses are ${brand}'s own sale and carry no creator share. The rate is fixed when the order is placed. Refunds, chargebacks and other reversals adjust the earnings attributable to the affected amount. The console shows sales, commission and earnings. Changes to the commission are announced at least 30 days ahead and apply only to orders placed from their effective date; accrued earnings follow their original terms.`,
        `The creator console shows Creator's sales, earnings, adjustments and payouts. Report suspected errors to ${support}; we investigate in good faith and correct errors with recorded adjustments.`,
        `Awards from official events are not royalties and are not part of this agreement. They are governed only by the Official Rules of the event.`,
      ] },
      { h: '6. Payouts', body: [
        `Creator's earnings are amounts ${op} owes Creator under this agreement. They are not a deposit, an escrow, a wallet or money that can be sent to other users. ${brand} pays them from its own funds through a licensed business payment provider, only to a verified personal payout account in Creator's own legal name (business, corporate and third-party accounts are not accepted), under the Creator Earnings and Payout Policy; it never pays a third party on Creator's instructions. Creator does not need an account with any payment provider. A provider failing to deliver a payment does not cancel what is owed. If a transfer comes back, for example because the payout details were wrong or the receiving bank rejected it, ${brand} credits back the amount actually returned to it: on a returned international (SWIFT) transfer, charges that intermediary or receiving banks deducted on the way are borne by Creator.`,
        `${brand} may hold payment for a reasonable time for pending refunds, open disputes or early fraud warnings, chargeback risk, fraud investigations, sanctions checks, a payment that does not match its order, missing or expired tax forms, recipient verification, an unresolved non-Latin name mismatch or unsupported script, or legal requirements, and tells Creator why and what to do where the law allows. Verified creators whose names match cleanly and clear sanctions screening are never held solely for using a non-Latin identity or bank name. Before earnings become available, ${brand} applies fraud controls: Creator's first withdrawal waits for a review of the sales behind it; earnings from a sale are held for review when the buyer appears linked to Creator (the same account, card, email domain, network or device) or when sales show patterns typical of fraud, never because of how much or how fast a game sells; and while Creator is new, a set share of each sale may be kept in reserve for a set period and released automatically when no dispute arrives. Changing the sign-in email or the payout account and authorising a withdrawal need two-factor sign-in or a passkey, and withdrawals wait 48 hours after a change of sign-in email or payout account.`,
        `Payouts in Chinese yuan (CNY). When Creator is paid in CNY under the Creator Earnings and Payout Policy, Creator also provides ${op} with software development services for each of its Products while the Product is listed: developing and delivering the Product and its updates, and maintaining it, including fixing problems players report. The royalty under section 5 is the whole remuneration for these services; there is no separate fee. The services run from the date Creator accepts this agreement until it ends. For CNY payouts, ${op} declares each payout as payment for these software development services. For each payout, Creator can download from the creator console a payout record that names both parties, the date Creator accepted this agreement, the period the payout covers and its amount, and give it with this agreement to the wallet provider when asked.`,
      ] },
      { h: '7. Refunds, disputes and tax', body: [
        `${brand} handles player refunds and disputes. When a card issuer reports a sale as possibly fraudulent, ${brand} may refund the player in full. When a sale is refunded in full or in part, reversed, charged back or found to be fraudulent, both Creator's earnings and ${brand}'s commission from that sale are reversed in proportion to the amount refunded; the payment processing fee kept on a refunded sale, dispute fees and payout fees are borne by ${brand}. If a Product is removed or taken down for a serious violation or buyer harm under our rules, ${brand} holds that Product's unwithdrawn earnings and refunds eligible purchases (including gift purchases) made within the preceding 60 days, reversing the corresponding Creator earnings while ${brand} bears any unreturned payment processing fee. If a Product is taken down after a confirmed risk finding (such as fraud, using sales to move money, off-platform payments, or concealed or prohibited content), its held earnings are reviewed; when they are released, ${brand} may keep a penalty of up to 20% of the released amount (the rate in effect when the Product was taken down, shown in the creator console) and pays the rest to Creator at once. The penalty part is held for 30 days from its release, during which Creator can appeal the finding from the creator console; while an appeal is open, nothing is taken. If the appeal succeeds or ${brand} withdraws the finding, no penalty is taken and the held part is paid to Creator. Otherwise the penalty is taken once, only from earnings released from that hold (never from amounts refunded or charged back), and is shown in the creator console. Amounts already paid out may be offset against Creator's future earnings, or recovered as the law allows; ${brand} never debits Creator's bank account without authorisation, and never deducts the same adjustment twice. A partial refund leaves the player's access to the Product; a completed full refund ends access from the affected purchase. While a dispute is open the player keeps access and the earnings from that sale are held; if the dispute is lost, access from that purchase ends, and if it is won, the held earnings are restored once.`,
        `Creator is responsible for its own income taxes and must provide a valid tax form in the creator console as part of verification. The applicable form depends on tax status: IRS Form W-9 for US individuals and Form W-8BEN for eligible non-US individuals. A W-9 taxpayer number may be checked with the IRS before the first payout; where a US payee's number is missing or does not match, US law requires backup withholding of 24% of reportable payments, shown separately as tax. A W-8 form is valid until the end of the third calendar year after it was signed; we ask for a new one 90 days before it expires, and payouts wait from the expiry date until a valid form is on file. ${brand} withholds and reports tax where required, including on royalties to non-US persons where applicable, and issues forms such as Form 1099 or 1042-S as required.`,
      ] },
      { h: '8. Data protection and security', body: [
        'Creator uses player data it receives only to operate and support its Product, never sells it, and keeps it secure. Games must not collect payment details, passwords, sensitive data or children\'s data. Creator tells us promptly about a security problem that affects players or the Service.',
      ] },
      { h: '9. Warranties, indemnity and liability', body: [
        `Creator confirms that its Products and submissions are its own or properly licensed, accurately described, free of intentionally harmful code and lawful. Creator will cover reasonable third-party claims and direct costs caused by its breach of these promises, infringement or unlawful conduct; ${brand} will notify Creator promptly and cooperate.`,
        'Neither party is liable for unforeseeable indirect losses. Each party\'s total liability is limited to the greater of GBP 100 or the compensation paid or payable for the affected Products in the previous 12 months, except for amounts owed, required refunds, infringement, confidentiality and data-protection breaches, indemnified claims, fraud and liability that cannot be limited. Neither party guarantees sales, rankings or revenue.',
      ] },
      { h: '10. Confidentiality, term and termination', body: [
        'Each party keeps the other\'s non-public commercial terms, security information and personal data confidential.',
        `This agreement lasts until it ends. Creator can stop selling a Product or end the agreement at any time from the console. ${brand} can end it for a material breach after notice and a chance to fix it, or at once for serious fraud, prohibited content, security or legal risks. Existing player licences, accrued earnings, refunds, taxes and records survive. On termination, ${brand} pays the valid balance after legitimate adjustments (including a risk penalty under section 7), even below the usual minimum withdrawal once the applicable checks are complete; earnings are never forfeited for inactivity.`,
      ] },
      { h: '11. Changes and disputes', body: [
        `We give at least 30 days' notice, by email and in the console, of a change to the commission or another material commercial term, with the option to stop selling before it applies. This agreement is governed by the laws of ${state} and applicable US federal law, subject to mandatory law. Contact ${support} first; unresolved disputes go to the competent courts in ${state}. Notices are sent to the account's verified email and shown in the console.`,
      ] },
    ];

    case 'payouts': return [
      { h: '1. How earnings are counted', body: [
        `Creator earnings and withdrawals are in pounds sterling (GBP), whatever currency players paid in. The commission, which already covers payment processing and payout fees, is set out in the Creator Distribution Agreement. Changes to these terms are never applied to earnings you already have.`,
        `Only royalties on sales are creator earnings that can be withdrawn. Awards from official events are not earnings under this policy: a cash award is paid separately under that event's Official Rules, whatever your balance is, and does not count towards the minimum withdrawal.`,
        { rows: [
          ['Earnings and withdrawals', 'Pounds sterling (GBP)'],
          ['Review period', `${hold} from successful payment`],
          ['Minimum withdrawal', `${minGbp} of available earnings`],
          ['Payout method', `Bank transfer to a verified personal account in your own legal name (business or corporate accounts are not accepted), in one of these currencies: ${payoutCurrencies}`],
        ] },
      ] },
      { h: '2. States of your earnings', body: [
        { list: [
          `Pending: provisional earnings or earnings within the ${hold} review period after successful payment. Earnings may stay on hold while a refund, dispute or early fraud warning is unresolved, or while a sale is reviewed under our fraud controls.`,
          `Available: past the review period and free to withdraw once you have at least ${minGbp} available, subject to your verification.`,
          'Reserved: allocated to a payout request being processed. The reserved amount is unavailable for another request until we resolve that payout.',
          'Sent: our payout provider has sent the transfer. The recipient\'s bank or payout service may need more time to credit the funds. We mark it as delivered when we have confirmation of receipt; if the funds come back, the amount returned to us goes back to your available earnings (see section 4).',
        ] },
        'The review period does not stop later refunds or disputes from adjusting earnings. We may delay availability or payment for a proportionate reason, such as a risk review, a technical problem or a legal obligation, and tell you why; we remain responsible for paying what we owe.',
      ] },
      { h: '3. Before you are paid', body: [
        `${brand}—including creator licenses, free games, paid games, monetisation, payouts and tax reporting—is available strictly to individual natural-person creators; companies, enterprises, businesses and other organisations or legal entities are not supported or eligible. To set up payouts, enter your personal full legal name in Latin letters (as shown on your government ID and personal bank account) and provide your country information. Accept the Creator Distribution Agreement and this policy, complete identity verification and submit the required tax information. Once these checks pass, you can link and verify a personal payout account in your own legal name. We pay only to a verified personal account in your own legal name; business, corporate and third-party accounts are not accepted. Payouts are open to creators resident in the countries listed in section 8 of the Terms of Service. Currencies, methods and limits depend on our payout provider, applicable law and the payout options we offer. We pay through a licensed business payment provider from our own funds. Your bank details go straight to that provider; we keep only its reference for the account and masked details, such as the last four characters. Where your identity document or bank record uses a non-Latin script, we automatically transliterate that local-script name to Latin, run automated consistency matching against the Latin legal name you provided, and screen both the Latin and transliterated names (together with your profile and document countries) against applicable sanctions lists. If your names match cleanly and there is no sanctions match, payouts proceed automatically without blanket holds. We hold payouts for review only when a specific anomaly is flagged—such as a sanctions match, a clear mismatch between your local-script name and Latin legal name, an account mismatch, or a rare script that cannot be reliably verified automatically—and we may ask for a bank statement or an identity re-check with a document and a selfie.`,
        `Payouts in Chinese yuan (CNY) go to a digital wallet in mainland China and are available only while CNY is among the currencies listed in section 1. As with all payouts on ${brand}, CNY payouts are only for individual creators aged 18 or over, and require being a mainland Chinese citizen or a Hong Kong or Macao resident with a Mainland travel permit. Enter your name in Pinyin exactly as on your ID, with a space between your family name and given names. We declare these payouts as payment for the software development services described in section 6 of the Creator Distribution Agreement: developing, delivering and maintaining the games you license to us. One payout can be at most CNY 50,000, and the wallet provider limits each person to CNY 300,000 a year from all senders, not only us; we stop our own payouts to you once they reach CNY 300,000 in a calendar year. The first time you are paid, the wallet provider may ask you to link a bank card within 72 hours and to upload documents within 24 hours; you are responsible for providing them. The documents to give are the Creator Distribution Agreement and the payout record you can download for each payout in the creator console. If these steps are not completed, the transfer is cancelled and its amount returns to your available earnings.`,
        'When payouts are available on your account, you can withdraw part or all of your available GBP balance, from the minimum up, subject to applicable limits. Before you authorise the transfer, we show the GBP amount, any required tax withholding, the receiving currency, the exchange rate where the payout is converted, the estimated amount you will receive and the estimated timing. Authorised withdrawals are sent automatically through our payout provider. If a new quote would give you less than you authorised, we ask you to accept it before proceeding. Your receiving bank may charge its own fees.',
        'Do not give false information or split payouts to get around limits. New payout details are checked before they are used and we tell you when they change; a changed payout account is used for withdrawals only 48 hours after the change, and withdrawals also wait 48 hours after the sign-in email of your account changes (we tell both the old and the new address). Changing your payout account and authorising a withdrawal need two-factor sign-in or a passkey. Your first withdrawal is reviewed before it is sent. A payout already under way is never redirected to new details.',
      ] },
      { h: '4. Fees, failed payouts and adjustments', body: [
        'Payout fees are paid by us out of our commission and are never deducted from your withdrawal. We show required tax withholding separately. If a transfer fails, is returned or is cancelled, we confirm the outcome with our payout provider and restore the amount once, before sending a replacement. For a returned international (SWIFT) transfer, we restore the amount actually returned to us: charges that intermediary or receiving banks deducted on the way are borne by you, so check your payout details carefully. If a withdrawal needs a step from you, we tell you in the console and by email; if it is not completed within 7 days, a withdrawal not yet funded is cancelled and its amount returns to your available earnings. A withdrawal not yet funded is also cancelled if your cleared earnings fall below zero, for example after a lost dispute. Refunds and chargebacks adjust the earnings from the affected sale. Any amount already paid may be offset against future earnings under the Creator Distribution Agreement.',
      ] },
      { h: '5. Suspension, termination and unclaimed amounts', body: [
        `We may suspend payouts for missing verification, credible fraud, sanctions, legal orders, material disputes, provider restrictions or recent changes to payout details, and tell you what to do as far as the law allows. When an account or the agreement ends, we pay the valid balance after legitimate adjustments, even below the minimum where practicable. Earnings never expire for inactivity. Amounts we cannot pay are handled under unclaimed-property law. Questions: ${support}.`,
      ] },
    ];

    case 'privacy': return [
      { h: '1. Who we are', body: [
        `This Privacy Policy explains how ${op} ("we") collects and uses information when you use ${brand} as a player, creator or visitor. ${op} is the data controller for the Service. Contact: ${legal}, ${op}, ${address}.`,
      ] },
      { h: '2. What we collect', body: [
        { list: [
          'Account: email address, display name, your role (player, creator, administrator), your age confirmation and how you sign in.',
          'Gameplay: games you play and for how long, trial time, saves, stats and leaderboard entries that games keep with us, messages relayed in multiplayer rooms, purchases, refunds and reviews.',
          'Friends: your friend code, your friends and friend requests, who you blocked, your status and privacy choices, your chat messages with friends, game invites, and reports you send.',
          'Orders and payments: what you bought, the price, taxes, the currency and amount you paid, the payment status and references, and billing details and limited card information that our payment provider returns to us (such as the card brand, last four digits and country). Our payment provider handles your full card details; we never see your full card number.',
          'Creators: projects, uploaded files, versions, verification screenshots, listings and agent connections. For creators who sell, we collect legal payee and country details, agreement acceptance, identity and tax verification information (including issuing country and any non-Latin name transliteration and name-matching results used for verification and sanctions screening), payout details, earnings, and payout history. We share the recipient and transfer details our payout provider needs to pay you.',
          'Device, coarsely: the kind of device and the browser family, plus IP addresses in short-lived security logs. No exact browser version and no fingerprinting.',
          'Ad measurement, only if you allow it: the ID of the Reddit ad click that brought you here, the campaign name, when you agreed and the age you confirmed.',
          `What you send us: messages to support or to ${legal}, reports and appeals.`,
        ] },
      ] },
      { h: '3. Why we use it', body: [
        'To run your account; let you play and buy games; deliver purchases, handle refunds and disputes; calculate and pay creators what we owe them; show creators how their games are played; check games for safety and originality; prevent fraud and abuse; answer you; and meet legal, tax and accounting duties.',
        'Where the GDPR or similar laws apply, we rely on: performing our contract with you (your account, purchases, creator payouts); legal obligations (tax, accounting, sanctions, consumer rights); our legitimate interests in security, fraud prevention, moderation, reliability and improving the Service, balanced against your rights; and your consent where it is required, which you can withdraw at any time.',
        'We do not sell personal information for money and do not show third-party ads. We share information with an ad network only if you allow ad measurement, and we rely on your consent for it. Some laws call this sharing for targeted advertising; you can withdraw your consent at any time on the Cookie Policy page. We do not use your content or data to train AI models unrelated to running the Service.',
      ] },
      { h: '4. Who we share it with', body: [
        { list: [
          'Hosting and AI: Cloudflare runs the Service and the games, sends our emails, and runs the automated checks of uploaded games as well as the AI features for creator tools, player assistance, and support and report triage.',
          'Payments: our licensed payment processor processes payments and refunds, checks for fraud, calculates tax and shows local currencies at checkout. It may collect personal data, including through cookies and similar technologies on its checkout page, such as transaction data and information about the device and browser you pay with, and uses it to provide its services to us, including fraud prevention and detection, authentication and analytics about how its services perform, under its own privacy policy.',
          'Creator payouts: our licensed business payout provider receives the payout and recipient details needed to pay creators, under its own privacy notice. For payouts in Chinese yuan (CNY), it passes your name, wallet account and the payment to a licensed digital wallet provider in mainland China, which processes them there under its own privacy notice.',
          'Identity and tax verification: our identity-verification provider processes your identity document, selfie check and issuing country when creator verification is required, under its own privacy notice; our tax-compliance provider processes tax forms (such as W-9 and W-8BEN) and prepares required tax filings such as Form 1099 or 1042-S, under its own privacy notice.',
          'Creators of games you buy: they see aggregated sales and play statistics for their own games, not your payment details or email address.',
          'Games and other players: a game you play receives your player name and a player id; your reviews and leaderboard entries show your public name.',
          'Friends: your friends see your status and, unless you hide it in your privacy settings, which game you are playing and for how long. People can find you by your friend code, and by your name if you allow it.',
          'Ad measurement, only if you allow it: Reddit receives the ad click\'s ID, a hashed form of your email address, and the fact and time that you created an account, first played, first published a game or paid, with the amount. Reddit can match this to a Reddit account and uses it under its own privacy policy, including to improve its ads. It does not receive your name, card details or the games you play.',
          'Advisers, authorities and successors: our professional advisers; authorities and rights holders when the law requires it or to protect people and the Service; and a buyer if the Service is sold, subject to this policy.',
        ] },
      ] },
      { h: '5. How long we keep it', body: [
        `We keep account and gameplay data while your account is open. When you delete your account on your Account page, your email, name, saves, stats, scores, reviews, security check records and trial launch records are deleted or cleared at once. To prevent free-trial, coupon, self-referral and refund abuse across deleted and recreated accounts, we retain non-reversible salted cryptographic hashes of your email address and payment card fingerprint (never your plaintext email or card details) along with minimal abuse-prevention counters (such as your recent 30-day refund count and any enforcement flag). Purchase, payment, payout and tax records are kept, no longer linked to your name or email where possible, as long as the law requires, usually up to 7 years. Security logs are kept for a short time.`,
        `Chat messages are deleted ${chatDays} days after they are sent, and at once when you or the friend you chatted with deletes their account. Your friends, friend requests, blocks and invites are deleted with your account. Reports about abuse are kept so we can act on them.`,
        'We keep the ad click for 28 days and our record of the results for 180 days. Both are deleted at once when you withdraw your consent or delete your account. Information already sent to Reddit is kept under Reddit\'s policy.',
      ] },
      { h: '6. Your rights', body: [
        `Depending on where you live, you can ask to see, correct, export or delete your information, restrict or object to how we use it, and withdraw consent. You can delete your account yourself on your Account page. Send other requests to ${legal}. We may need to confirm it is you, we accept authorised agents where the law requires, and we answer within the time the law sets. We will not discriminate against you for using your rights. You can also complain to your local data protection authority.`,
      ] },
      { h: '7. Children', body: [
        `The Service is not directed to children under 13, and we do not knowingly collect personal information from them. If we learn that a child under 13 has an account, we delete it and its data. A parent or guardian can write to ${legal}.`,
        'We measure ads only for people who confirm they are at least 18.',
      ] },
      { h: '8. Where it is processed, and security', body: [
        `${op} is based in the United States, and our providers process information in other countries too. Where the law requires it, we use safeguards such as standard contractual clauses; ask ${legal} for details. We protect information with encryption in transit and access limited to those who need it, but no service can guarantee absolute security. If you are paid in Chinese yuan (CNY), your payout details are transferred to and processed in mainland China.`,
      ] },
      { h: '9. Changes and contact', body: [
        `We may update this policy. The effective date shows the current version, and we will tell you about important changes before they apply. Questions and requests: ${legal}.`,
      ] },
    ];

    case 'cookies': return [
      { h: 'Cookies', body: [
        `${brand} is operated by ${op}. We use only the cookies the site needs to work: one that keeps you signed in, one that remembers your language so pages we send are in it, one that remembers your chosen day or night theme, one that lets a game you opened know it may run for you, and, when you play without an account, one that keeps your guest progress in this browser. We load no third-party advertising or analytics scripts. There is one optional cookie, described below, and it is set only if you arrive from one of our ads and answer our question about it.`,
        'When you pay, our payment provider\'s checkout page sets its own cookies for payment security and fraud prevention, under its own cookie policy.',
      ] },
      { h: 'Ad measurement (optional)', body: [
        'If you arrive from one of our ads on Reddit, we ask whether we may measure it. If you allow it, a cookie keeps your answer, the ad click\'s ID, the campaign name and the age you confirmed for up to 28 days. If you refuse, a cookie keeps only your refusal for 28 days, so we do not ask again. If your browser sends the Global Privacy Control signal, we treat it as a refusal. You can change your mind at any time on this page; we then delete what we kept.',
      ] },
      { h: 'Stored in your browser', body: [
        'Some choices are kept in this browser only and never sent to us:',
        { list: [
          'whether visual effects are on or off, and whether they failed on this device during this visit;',
          'games you played recently, games you have seen in the discovery queue, and when you last visited, so the store can say what is new.',
        ] },
        `Clearing your browser's site data removes all of it. Games may keep their own data in your browser; that belongs to each game. Questions: ${legal}.`,
      ] },
    ];

    case 'copyright': return [
      { h: 'Our approach', body: [
        `${brand} respects intellectual property. Creators must own, or have permission for, everything they upload and sell. ${op} is a service provider under the US Digital Millennium Copyright Act (17 U.S.C. §512): we respond to valid notices of claimed infringement by removing or disabling access to the material, we let creators answer with counter-notices, and we terminate the accounts of repeat infringers in appropriate circumstances. This process does not decide ownership in place of a court.`,
      ] },
      { h: 'Designated agent', body: [
        `Our agent to receive notices of claimed infringement is registered with the US Copyright Office's DMCA Designated Agent Directory under registration number ${dmcaReg}, for ${op} and the alternate names ${brand}, hearthcade.com, hearthcade.app and horylo.com.`,
        { rows: [['Designated agent', agent], ['Mailing address', address], ['Telephone', agentPhone], ['Email', legal], ['Registration', dmcaReg]] },
        'The quickest way to send a notice or a counter-notice is the form on this page, which asks for every element the law requires. Notices by post or email to the agent are handled the same way. The agent only handles copyright notices; other requests sent to it may not get an answer.',
      ] },
      { h: 'Copyright notices', body: [
        'A notice must be in writing and include:',
        { list: [
          'a physical or electronic signature of a person authorised to act for the copyright owner;',
          'the copyrighted work claimed to be infringed (or a representative list, for several works);',
          'the material claimed to infringe and enough information to find it, such as the game\'s page address;',
          'your name, address, telephone number and email address;',
          'a statement that you believe in good faith that the use is not authorised by the copyright owner, its agent or the law;',
          'a statement that the information in the notice is accurate and, under penalty of perjury, that you are authorised to act for the owner of the right claimed to be infringed.',
        ] },
        'Knowingly misrepresenting that material infringes can make you liable for damages (17 U.S.C. §512(f)).',
      ] },
      { h: 'What happens to a notice', body: [
        { list: [
          'You get a copy of your notice with its reference by email as soon as it arrives.',
          'Our copyright agent reviews it, usually within two business days. A notice that misses a required element is answered with what is missing.',
          `When it is valid, we disable access to the game at once: it goes offline, cannot be put back online or republished by any path while the notice stands, and its listing leaves the store. Files and purchases are kept.`,
          'We tell the creator, with a copy of the notice (your name, organisation, email and the works and material you named; not your address or telephone number), and how to send a counter-notice.',
          'Every step, email and decision is recorded with its time, and kept.',
        ] },
      ] },
      { h: 'Counter-notices', body: [
        'If you believe your game was removed or disabled by mistake or misidentification, you can send our copyright agent a counter-notice. The form on this page is for the creator of the game, signed in; it opens from the link in the email we sent. A counter-notice must include:',
        { list: [
          'your physical or electronic signature;',
          'the material removed and where it appeared before removal;',
          'a statement under penalty of perjury that you believe in good faith it was removed by mistake or misidentification;',
          'your name, address and telephone number, and a statement that you consent to the jurisdiction of the US federal district court for your address (or, outside the US, any judicial district in which we may be found) and will accept service of process from the person who sent the original notice or their agent.',
        ] },
        'We forward a valid counter-notice, with your details, to the person who sent the original notice, and restore the material 10 business days later (and no more than 14) unless they first tell us they have filed a court action to stop the infringement. Knowingly misrepresenting that material was removed by mistake can make you liable for damages. Other content rules may still apply.',
      ] },
      { h: 'Repeat infringers', body: [
        `Each valid notice that leads us to disable a creator's game is a strike on their account. It is taken off if the notice is withdrawn or the game is restored after a counter-notice. A creator with three strikes within twelve months is a repeat infringer: we terminate their account and stop selling their games, unless the circumstances show the strikes were not infringement (for example, notices later withdrawn). We may act sooner for clear or deliberate infringement. A terminated creator may not open a new account.`,
      ] },
      { h: 'Standard technical measures', body: [
        `${brand} accommodates and does not interfere with standard technical measures that copyright owners use to identify or protect copyrighted works, within the meaning of 17 U.S.C. §512(i). Games are served as their creators uploaded them: we do not remove copyright notices, watermarks, licence files or rights metadata from their files. Every new version is checked for copies of other games on the platform before it goes live, and players can report a game that copies someone else's work.`,
      ] },
      { h: 'Other complaints', body: [
        `For trademark, impersonation, privacy or other legal complaints, write to ${legal} with the right concerned, where the content is and your evidence. We handle them under the Content and Acceptable Use Policy.`,
      ] },
    ];
  }
}
