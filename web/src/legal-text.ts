// The text of the legal pages (/legal/...), in English, which prevails. Each other site language has a faithful
// translation in web/src/legal/<lang>.ts with the same sections, paragraphs, lists and rows (tests/legal-i18n.mjs):
// change every translation in the same commit as the English. The pages tell readers the English prevails
// (web/src/pages/Legal.tsx). Plain data with no t() calls, so the translation scanner leaves it alone.
//
// The model these texts describe (docs/connect-usd.md): creators are the sellers of their games, gifts and build skills.
// Players pay straight into the creator's own selling account with our payment provider (Stripe Connect direct charges),
// in US dollars with adaptive local-currency pricing at checkout. HearthCade runs the store and the checkout, takes one
// commission from each sale (platform_fee_percent, platform_fee_open_percent, skill_fee_percent) and never holds
// creators' money. The payment provider takes its processing fee from the creator's account, checks who the creator is,
// issues the tax forms and pays the balance out. Horylo LLC itself sells only the creator licenses. The pages say "our
// payment provider" and never name the company. Explicit sexual content, gambling and cash-out are never allowed, which
// keeps the catalogue inside the payment provider's rules (src/content-check.js and src/release-gate.ts enforce the rule).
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
  /** where creators can open a selling account: country names in the page language, already joined into a list */
  sellerCountries: string;
  /** the designated copyright agent as registered with the US Copyright Office: name, phone and registration number */
  agent: string; agentPhone: string; dmcaReg: string;
}

export function legalText(doc: LegalDoc, v: LegalVars): Section[] {
  const { brand, op, state, address, support, legal, cut, openCut, skillPct, hours, minutes, limitN, limitDays, chatDays, sellerCountries, agent, agentPhone, dmcaReg } = v;
  const window = hours % 24 === 0 ? `${hours / 24} day${hours === 24 ? '' : 's'} (${hours} hours)` : `${hours} hours`;

  switch (doc) {
    case 'terms': return [
      { h: '1. Who we are and what these Terms cover', body: [
        `These Terms of Service govern your use of ${brand}, including its website, installed apps, game player, creator console, publishing tools, APIs and related features (the "Service"). ${brand} is operated by ${op}, a ${state} limited liability company in the United States ("${brand}", "we", "us"). By creating an account or using the Service you agree to these Terms. ${brand} is strictly for individual natural-person players and creators acting in their own personal capacity—including free games, paid games, creator licenses, selling accounts and payouts. Companies, enterprises, businesses and other organisations or legal entities are not supported and may not hold accounts, purchase creator licenses or publish games on ${brand}.`,
        `Purchases are also governed by the Digital Purchase Terms and the Refund Policy. Creators who sell on ${brand} also accept the Creator Distribution Agreement and the Selling and Payout Policy. The Content and Acceptable Use Policy applies to everyone. The Privacy Policy explains how we handle personal information. Mandatory consumer law where you live prevails over anything in these documents that conflicts with it.`,
      ] },
      { h: '2. Accounts and age limits', body: [
        'You must be at least 13 years old to use the Service, and older where the law where you live sets a higher minimum age. If you are under the age of majority where you live, a parent or guardian must agree to these Terms for you. Games rated 18+ may be opened only by users aged 18 or over.',
        `All creators on ${brand}—whether creating or publishing free games or paid games, purchasing a creator license, selling games or build skills or receiving payouts—must be individual natural persons aged 18 or over (or the age of majority where they live) acting in their own personal capacity. Companies, enterprises, businesses and other organisations or legal entities are not supported and are not eligible for accounts, creator licenses or publishing. Individual creators may collaborate with other individual account holders on a shared project, with the individual project owner remaining the only seller and payee. Self-employed individuals and sole proprietors count as individuals only when they register, contract, open their selling account and receive payouts in their own legal name; single-member LLCs, companies, studios and other entities are not eligible, even when one person owns them.`,
        'Give accurate account details, keep your sign-in safe, and tell us at once if you think someone else is using your account. You are responsible for what you, and the tools and AI agents you authorise, do under your account. An automated agent cannot accept a contract for you unless you actually gave it that authority. Do not sell, rent or transfer accounts.',
      ] },
      { h: '3. What the Service is', body: [
        `${brand} distributes independently made web games that run in a browser. Creators keep their intellectual property and grant us the right to distribute their games. Games, gifts and build skills are sold by the creators who made them: the creator named on the listing is the seller, and your payment goes to the creator's own account with our payment provider. ${op} runs the store and the checkout, takes a commission from each sale, delivers what you bought, and handles support and refunds for the creators under the Refund Policy. Creator licenses are sold by ${op} itself.`,
        `We are not a bank, a wallet, an escrow or a money-transfer service, and we never hold creators' money. ${brand} has no stored-value balance that players can top up, withdraw or send to other people, and it offers no tips, donations, crowdfunding or payments between users. A gift is a game bought for a named friend, not a gift card, credit or stored value. Virtual items, in-game currency, scores and progress have no cash value, cannot be exchanged for money or traded, and are not your property.`,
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
        'You can stop using the Service and delete your account at any time. We may suspend or close an account, or remove content, for a serious breach of these Terms, unlawful conduct, fraud, a security risk or when the law requires it. Where we can, we tell you why and how to appeal. Closing an account does not cancel valid refunds, a creator\'s right to the money in their own selling account, or statutory rights. Some records must be kept for tax, legal, fraud-prevention and dispute purposes.',
      ] },
      { h: '7. Third-party services', body: [
        'The Service relies on outside providers for hosting and for payments, including creators\' selling accounts, their identity checks and their payouts; the Privacy Policy describes them. Their own terms apply to their services. We remain responsible for our own obligations to you. A link to another site, or a game that talks to one, is not an endorsement.',
      ] },
      { h: '8. Where the Service is available', body: [
        `${brand} is operated from the United States. You may not use the Service if you are located in, ordinarily resident in or a citizen of a country or region that is under comprehensive sanctions or that our payment provider does not serve, which today means Cuba, Iran, North Korea and Syria, and the Crimea, Donetsk and Luhansk regions of Ukraine, or if you are named on, or owned or controlled by someone named on, a United States, United Kingdom, European Union or United Nations sanctions or restricted-party list (such as the US Commerce Department's Entity List and Denied Persons List), and you may not use it to deal with such a person. We may limit purchases, paid features or selling by country where the law, sanctions or our payment provider require it; where a limit applies, we tell you before you pay or open a selling account. Do not use false details, another person's account or a network tool to get around these limits.`,
        `Paid purchases are open everywhere the first paragraph of this section and the law allow. Creators can open a selling account if they live in: ${sellerCountries}. We open or close countries as our payment provider and the law allow; this list always shows where creators can sell today.`,
      ] },
      { h: '9. Warranties and liability', body: [
        'To the extent the law allows, free and experimental features are provided as available, without implied warranties beyond those that cannot be excluded. We do not promise that the Service will be uninterrupted or that every game will be free of errors. Nothing here excludes statutory guarantees about the quality or conformity of digital content you buy, or remedies that cannot be waived.',
        'To the extent the law allows, neither party is liable for indirect or consequential losses that were not reasonably foreseeable. For creators, our total liability in any 12 months is limited to the greater of USD 100 or what you paid us for the affected service in that period, except for amounts we owe, refunds the law requires, and liability that cannot be limited. Nothing in these Terms limits liability for fraud, wilful misconduct, or death or personal injury caused by negligence.',
      ] },
      { h: '10. Changes, governing law and disputes', body: [
        'We will publish the effective date of each version and give reasonable notice before material changes take effect. Changes apply to the future: they do not reduce what creators have already earned or what you have already bought. If you do not accept a change, you can stop using the affected services.',
        `These Terms are governed by the laws of ${state} and applicable United States federal law, but you keep the mandatory consumer protections of the country where you live. Please contact ${support} first so we can try to resolve a problem. Creator disputes go to the competent courts in ${state} unless the law requires otherwise. Consumers keep their access to local courts, consumer authorities and alternative dispute resolution. We do not impose mandatory arbitration or a class-action waiver.`,
        `If a provision is unenforceable, the rest still applies. Not enforcing a right is not a waiver. You may not assign your account or these Terms without our permission. We may transfer the Service to a successor only if your rights are preserved. Contact: ${support} · ${op}, ${address}.`,
      ] },
    ];

    case 'purchases': return [
      { h: '1. Who sells to you', body: [
        `Games, games bought as gifts and build skills are sold by the creators who made them. The creator named on the listing is the seller: the purchase contract is between you and that creator, and the payment is charged on the creator's own account with our payment provider, so your statement may show the creator's name. ${op} runs the store and the checkout on the creators' behalf: it records your order, delivers what you bought, answers you first when something goes wrong, and decides and makes refunds under the Refund Policy. Creator licenses are sold by ${op} itself.`,
        'Each listing describes the game, the devices it supports, whether it needs a connection or an account, and other material conditions. Please read them before buying. Your order is confirmed when the payment succeeds and we show a confirmation; returning to our site from the payment page is not confirmation on its own. Some payment methods take longer to confirm. We may decline or cancel an order before it is confirmed where the payment appears fraudulent or unauthorised, where the law or sanctions do not allow the sale, or where the item is not offered where you are. If we cannot deliver a paid order, or cancel one after taking payment, we refund it in full. If the card issuer later reports a payment as possibly fraudulent, we may refund it in full, which ends access from that purchase.',
      ] },
      { h: '2. Prices, currencies and payment fees', body: [
        `Prices on ${brand} are set in US dollars (USD). Where available, checkout lets you pay in your local currency. The exchange rate for that is set by our payment provider and includes its conversion charge, so the local amount can differ from a conversion at the market rate; that charge belongs to the provider and is not part of our price.`,
        'Before you pay, checkout shows the total and currency you will be charged, including any tax and charges we must disclose. Where checkout offers the choice, you can pay in US dollars. Your bank or card issuer may charge its own fees under its own terms; they are not part of our price. Available currencies and payment methods depend on the purchase and on where you are.',
        'Your order, its price and any refund are recorded in USD at the amounts confirmed at checkout. Changing our payment provider never changes what you already bought.',
      ] },
      { h: '3. Taxes, discounts and errors', body: [
        'Where sales tax, VAT or GST has to be added to your purchase, checkout shows it before you pay. Where a price is shown including tax, the tax is part of that price and your receipt shows it. Discounts, sales and coupons follow the conditions shown with them, such as their dates, the items they cover and how often they can be used. They have no cash value, cannot be exchanged, sold or transferred, and end when stated. We may cancel a code obtained or used against its conditions or these Terms. We may correct an obvious pricing or technical error before an order is accepted. We never raise the amount of a confirmed charge without asking you again.',
      ] },
      { h: '4. What you get', body: [
        'A game purchase gives you the licence described in the Terms of Service and on the listing, tied to your account. It is not ownership of the game\'s code or assets. Free trials, where offered, let you try part of a game before buying, under the limits shown on the game\'s page; trial time does not create a paid licence. For a paid game, submitting a rating or review requires purchasing the game and meeting the qualifying play requirement, not merely playing a free trial; if you later receive a refund, any review you already posted remains published unless it breaks our rules. A creator taking a game off sale (or a minor, fixable issue) does not take it away from people who bought it. If we remove or take down a game for a serious violation or buyer harm, eligible purchases made within the last 60 days—including games bought as gifts—are refunded to the original buyer\'s payment method (unless the buyer\'s account was suspended for breaking our rules, or the payment is already under a bank dispute); for a gift, we notify both the gift buyer and the recipient. If legal, security or technical reasons otherwise make a game unavailable, we tell you where we can and provide the remedies the law requires.',
        'A game bought as a gift goes to your friend the moment you pay. Gifts can only be sent between friends, are always a specific game, and are never a gift card, credit or stored value. A build skill is written guidance about how a game was built, never source code, and is shown in full the moment you pay. Creating and publishing free games and sharing free build skills require no creator license. A creator license is available only to individual natural-person creators acting in their own personal capacity (not companies, enterprises or organisations); for the period shown when it is bought, it lets its holder open a selling account, sell paid games (including publishing or updating paid games and running sales, free trials, discount codes, keys or bundles), sell paid build skills, use the Creator AI Assistant, invite team members to projects, and host game jams and festivals. When a time-limited creator license ends, existing live games stay live, free games remain available to publish and manage, and creators keep their selling account, the money in it and their sales history. Before checkout, the buyer of a creator license declares that they are an individual (including a self-employed person or sole proprietor) who will sell in their own legal name, and the country they live in; we keep that declaration. Where selling accounts are not available in that country we advise against buying a license, because the buyer could not sell, and except where the law requires it a license is not refunded for that reason or because the declaration was untrue.',
      ] },
      { h: '5. The right to cancel', body: [
        'Where the law gives you a period to cancel an online purchase (in the EU and UK usually 14 days), you keep that right unless a legal exception applies. Games, gifts and build skills are digital content supplied at once: before you pay, you tick a separate box asking for immediate access and confirming that you understand you then lose the right to cancel. That box is never pre-ticked, and accepting these Terms does not count as that request. For games, our own Refund Policy still applies.',
      ] },
      { h: '6. Support and refunds', body: [
        `Contact ${support}, or use Purchases and refunds in your account. You do not have to contact the creator: we handle purchase issues, support and refunds for them, and reach out to the creator ourselves if technical help is needed. Refunds go back to the original payment method in the original payment currency, through our payment provider's refund process. A later change in exchange rates does not change the amount of your original purchase. See the Refund Policy.`,
      ] },
    ];

    case 'refunds': return [
      { h: '1. Refunding a game yourself', body: [
        `Games on ${brand} are sold by their creators. ${op}, which runs ${brand}, decides and makes refunds for them under this policy. You can submit a self-service refund for a game if all of the following apply:`,
        { list: [
          `you bought it less than ${window} ago,`,
          `you have played it for less than ${minutes} minutes in total, free trial included, and`,
          'you have not refunded this game before: a game refunded once and bought again cannot be refunded a second time.',
        ] },
        `While signed in, press Refund on the game's page or under Purchases and refunds. No reason is needed. ${brand} checks these rules itself: when a purchase does not meet them, the Refund button is greyed out and the reasons are listed next to it. Play time is measured by ${brand}, not by the game: each session counts from the moment it starts until the page showing the game last checked in, which it does every 30 seconds while the game is open.`,
        `We submit an approved refund to our payment provider for the full amount you paid, using the original payment method and currency where possible. It is paid from the creator's selling account. A refund can remain pending while the provider processes it, or until that account has the money to cover it; you are owed the full amount either way. When a full refund succeeds, access from that purchase ends; a partial refund leaves your access in place. Any review you already posted for the game remains published unless it breaks our Content and Acceptable Use Policy (while free-trial-only players cannot review paid games without purchasing them). Your bank may take additional time to post it. We deduct no payment fees from your refund. If the refund fails or does not arrive, contact ${support}.`,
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
        'Games bought as a gift for a friend are not eligible for voluntary buyer refunds: the game goes to your friend the moment you pay, and before paying you confirm that neither of you can cancel or request a voluntary refund. However, if we remove or take down a game for a serious violation or buyer harm, our 60-day takedown refunds include gift purchases made within 60 days before the takedown: we refund the gift buyer to their original payment method (unless the gift buyer\'s account was suspended for breaking our rules, or the payment is under a bank dispute) and notify both the gift buyer and the recipient. Build skills are non-refundable: a skill is shown in full the moment you pay. Creator licenses are refunded where the law requires it; write to support if something went wrong. Virtual items, in-game currency and progress are not refunded on their own unless the law requires it. Before buying a creator license you complete a declaration: that you are an individual (including a self-employed person or sole proprietor) who will sell in your own legal name, and the country you live in. If selling accounts are not available in that country we advise against buying one. Except where the law requires it, a license is not refunded because you cannot sell when your declaration was untrue or selling accounts are not available in your country.',
      ] },
      { h: '5. Payment currency', body: [
        'Refunds are made to the original payment method and in the original payment currency where possible. If you paid in your local currency at checkout, our payment provider returns the money in that currency using its refund process for the original conversion. We do not recalculate a refund using a newer exchange rate or our settlement currency. Your bank\'s posting times and any fees your card issuer charged on its own are outside our control.',
      ] },
      { h: '6. Disputes with your bank', body: [
        `If something is wrong with a purchase, use Refund or write to ${support} first: it is quicker than a dispute. If you dispute a payment with your bank instead, you keep access to what you bought while the dispute is open, though self-service refunds for that purchase are paused. Access continues if the dispute is decided in the seller's favour, and ends if the dispute is decided in yours. If a dispute is decided in your favour for only part of the price, it settles that purchase: we make no further refund of the rest, including if we later remove the game. We may look into repeated deliberate refund or dispute abuse, but we never deny a right the law gives you because of it.`,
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
        `Official platform-operated skill-based Game Jams and Game Festivals conducted by ${brand} under published Official Rules are permitted, including platform-funded awards and free entry without requiring a paid creator license; no purchase or fee is ever required to enter or to claim or receive an official award. A cash award is paid by us directly to the winner's own bank or payment account after identity, tax and payment checks. It is not a sale, does not go through the winner's selling account, and is never kept as a balance on ${brand}. Creator-hosted and community jams or festivals must remain strictly free to enter and must not offer or promise cash, gift cards, paid game redeem keys, cryptocurrency or anything else of real monetary value, whether on or off the Service; they may offer only non-monetary community recognition such as badges, custom criteria and featured collections. Entries submitted to a game jam must be free games and must remain free until voting ends; after voting ends, a creator with an active creator license may set a paid price for the game (existing players keep access for free). Store showcase festivals may include both free and paid games.`,
        'Games must not offer cash-out, stored value, currency or items that can be traded or sold for real money, crypto speculation, or sales of virtual items outside the game\'s own fictional economy. Ordinary in-game rewards, loot and progress with no monetary value are fine, including fictional card or dice mechanics that nothing of value can be bought for or won from.',
      ] },
      { h: '4. Other prohibited content and conduct', body: [
        { list: [
          'illegal content, threats, targeted harassment, hate against protected groups, and promotion of real-world violence, extremism, self-harm or suicide;',
          'infringement of copyright, trademarks or likeness, impersonation, misleading listings and copies of other creators\' games;',
          'privacy violations, doxxing and collecting personal data, passwords or payment details through a game;',
          'malware, spyware, crypto-mining, hidden downloads, unauthorised network access and attempts to escape the game sandbox;',
          'manipulating reviews, sales, rankings, achievements or leaderboards, submitting reviews on paid games without purchasing them (free-trial-only users cannot review paid games), coupon or referral abuse, fake orders, self-purchases meant to move money, and false details in a selling account;',
          'selling regulated or prohibited goods or services through games or links; taking payments, tips, donations or crowdfunding inside a game or through links, outside the platform\'s checkout; and selling in-game currency or items for real money.',
        ] },
      ] },
      { h: '5. AI-generated content and declarations', body: [
        'AI-assisted creation is welcome. The creator stays responsible for what the game contains or generates, including rights in its assets. Declare content descriptors, languages, devices and other metadata accurately, and update them when a new version changes them. A game that generates content while it runs needs safeguards that keep it within this policy.',
      ] },
      { h: '6. Review, reports and appeals', body: [
        `Every version is checked automatically before it goes live: it is played in a test browser, compared with its declared content, and refused if it breaks this policy. Admins can review, delist or remove games, restrict features, suspend sales or accounts, keep evidence and report to authorities where the law requires. Measures are proportionate; if there is imminent harm or a legal order, we may act without notice.`,
        `Report a game with "Report this game" on its page, or write to ${legal} with where the content is and why it breaks this policy. Copyright complaints follow the Copyright Policy. Where the law requires it, we acknowledge reports, explain our decisions and let you ask for them to be reviewed by writing to ${legal}. Restrictions on selling follow the Creator Distribution Agreement. They stop new sales; they never take money out of a creator's selling account, other than through refunds of affected sales.`,
      ] },
      { h: '7. Payment providers\' rules', body: [
        'These rules are deliberately at least as strict as the rules of our payment provider for the products sold here and the payments taken for them. If those rules change, we may restrict affected games, with notice where possible and without taking away what players already bought. Never try to route a prohibited sale through another currency, provider, donation, external link or a false description.',
      ] },
    ];

    case 'creators': return [
      { h: 'About this agreement', body: [
        `This Creator Distribution Agreement is between ${op} ("${brand}") and the individual natural person who publishes and sells games or build skills on ${brand} ("Creator"). ${brand} is strictly for individual natural-person creators across the entire platform—including creator licenses, free games, paid games, selling accounts and payouts; companies, enterprises, businesses and other organisations or legal entities are not supported or eligible. This agreement governs how ${brand} distributes Creator's games and build skills ("Products"), how Creator sells them through ${brand}, and the commission ${brand} takes. The Terms of Service, the Content and Acceptable Use Policy and the Selling and Payout Policy also apply. Creator must accept this agreement and the Selling and Payout Policy before opening a selling account or offering a Product for sale.`,
      ] },
      { h: '1. Authority and eligibility', body: [
        'Creator confirms that Creator is an individual (natural person) aged 18 or over (or the age of majority where Creator lives) acting in Creator\'s own personal capacity—not a company, enterprise, business or other organisation or legal entity—and has the authority to enter this agreement and the rights needed to distribute each Product. A self-employed individual or sole proprietor qualifies only when Creator contracts, opens the selling account and receives payouts in Creator\'s own legal name; single-member LLCs, companies, studios and other entities are not eligible, even when one person owns them. To sell, Creator opens a selling account with our payment provider, under the provider\'s own account agreement, as an individual and in Creator\'s own full legal name. The provider checks Creator\'s identity and bank account itself; Creator gives it accurate country, identity and tax details and keeps them current. Creator must not be subject to sanctions or acting on behalf of a person subject to sanctions, and must live where selling accounts are available. Creator is responsible for the individual collaborators, agents and automated publishing tools Creator authorises.',
      ] },
      { h: '2. Ownership and the rights you grant', body: [
        `Creator keeps ownership of its Products. While a Product is listed, Creator grants ${brand} a worldwide, non-exclusive licence to host, cache, test, make available, market and distribute the Product to players through the Service, including in our apps; to use its name, screenshots, cover and description to promote it; and to make technical adaptations needed for delivery, compatibility, security and accessibility.`,
        `${brand} may let its hosting and service providers use these rights only to provide services to it. We do not sell Creator's intellectual property, and this agreement does not allow us to train AI models on Creator's code or content. Creator remains free to publish elsewhere.`,
        'The licence survives delisting or termination only as far as needed to honour licences players already bought, resolve disputes and keep required records.',
      ] },
      { h: '3. Who sells, and who is responsible for what', body: [
        `Creator is the seller of its Products. Each sale is a contract between Creator and the player, and the player's payment is charged directly on Creator's selling account. ${brand} is Creator's agent for a limited purpose: it runs the store and the checkout, shows players the terms of the sale, records orders, delivers Products, gives first-line customer support, and decides and makes refunds under the Refund Policy in Creator's name. ${brand} never receives or holds the sale price; it receives only its commission. Creator supplies the Product, the rights to distribute it, accurate disclosures and reasonable technical help when ${brand} asks Creator to assist with problems players report. Creator licenses are ${op}'s own sale.`,
        `Creator sets the price of its Products in US dollars (USD) within ${brand}'s price rules. ${brand} decides the payment currencies and methods offered at checkout. Neither party may change the commission on an order after it was placed. Creator is an independent contractor, not an employee, partner or franchisee of ${brand}.`,
      ] },
      { h: '4. Submitting Products', body: [
        'Creator gives complete and accurate metadata: what the Product is, screenshots and description, supported devices, languages, genre and tags, content descriptors and age rating, and whether it needs a connection or an account. Creator identifies third-party components and complies with their licences. Products must follow the Content and Acceptable Use Policy and must not include hidden monetisation, their own payment collection, tips, donations, external payment links, sales of in-game currency or items for real money, undisclosed data collection or malicious code.',
        `${brand} may test, review, reject, restrict, suspend or remove Products under its published rules and the law, and explains why where it can. Approval is not a certification that a Product is lawful or of good quality.`,
      ] },
      { h: '5. Commission', body: [
        `For each sale, ${brand} takes one commission, which is collected from the payment at the moment of the sale. Creator's selling account receives the rest, less the payment provider's processing fee:`,
        { rows: [
          ['Commission on game sales, including games bought as gifts', `${cut}%`],
          ...(openCut < cut ? [['Commission on game sales while its build skill is shared free (Open Implementation)', `${openCut}%`] as [string, string]] : []),
          ['Commission on build skill sales', `${skillPct}%`],
          ['Payment processing fee', 'Charged by the payment provider to Creator\'s selling account'],
          ['Currency of prices and commission', 'US dollars (USD)'],
          ['Payouts', 'From the selling account to Creator\'s own bank account, by the payment provider'],
        ] },
        `The commission is calculated on the price the player pays after the discounts Creator funds, excluding transaction taxes. A discount or coupon funded by ${brand} comes out of the commission and does not reduce what Creator receives. ${brand} takes no other share of a sale; the payment provider's processing, dispute and currency conversion fees are separate and are set by it. Creator licenses are ${brand}'s own sale. The rate is fixed when the order is placed. Changes to the commission are announced at least 30 days ahead and apply only to orders placed from their effective date.`,
        `The creator console shows Creator's sales, the commission on each and refunds; the selling account shows the payment provider's fees, the balance and payouts. Report suspected errors to ${support}; we investigate in good faith and give back any commission we took by mistake.`,
        'Awards from official events are not sales and are not part of this agreement. They are governed only by the Official Rules of the event.',
      ] },
      { h: '6. The selling account and payouts', body: [
        `The money from Creator's sales goes straight into Creator's selling account, where the payment provider holds it for Creator under Creator's agreement with it, and pays it out to Creator's bank account on the schedule shown there. ${brand} does not touch that money: it does not pay it out, delay it or send it to anyone else, and it owes Creator no earnings. The payment provider may ask Creator for information, or hold or limit the account, under its own terms; Creator settles that with it directly, and ${brand} helps where it can.`,
        `${brand} may stop new sales of Creator's Products for a reasonable time for fraud or payment-risk investigations, unusually many refunds or disputes, sanctions checks, a breach of this agreement or legal requirements, and tells Creator why and how to ask for a review where the law allows. This never takes money out of the selling account. Opening the selling account from ${brand} and changing the sign-in email need two-factor sign-in or a passkey. If Creator reports a change Creator did not make, ${brand} locks the way into the selling account until it has confirmed who Creator is.`,
      ] },
      { h: '7. Refunds, disputes and tax', body: [
        `${brand} handles player refunds under the Refund Policy, including refunds of sales reported as possibly fraudulent, unauthorised or made twice. Every refund is paid from Creator's selling account. ${brand} gives back its commission on the refunded amount; the payment provider may keep its processing fee, which Creator bears. When a player disputes a payment with their bank, the payment provider takes the disputed amount and its dispute fee from the selling account, and Creator can answer the dispute there; ${brand} sends Creator the facts it has about the sale. ${brand} keeps its commission while a dispute is open and when Creator wins it, and gives it back for the part that is lost. If a Product is removed or taken down for a serious violation or buyer harm under our rules, ${brand} refunds, from the selling account, eligible purchases (including gift purchases) made within the preceding 60 days, and gives back its commission on them. These deductions can take the balance of the selling account below zero; the payment provider then recovers it from later sales or from Creator's bank account under its own terms, and ${brand} neither pays nor collects it. A partial refund leaves the player's access to the Product; a completed full refund ends access from the affected purchase. While a dispute is open the player keeps access; if it is lost, access from that purchase ends.`,
        `Creator is responsible for the taxes that apply to its sales and its income, including any sales tax, VAT or GST that the law puts on the seller. Where the law makes ${brand} responsible, as a marketplace, for a tax on a sale, ${brand} may collect it at checkout on top of the price and pay it to the tax authority. The payment provider asks for the tax details it needs when Creator opens the selling account, and issues tax forms such as Form 1099-K where US law requires them. ${brand} does not withhold income tax from Creator's sales.`,
      ] },
      { h: '8. Data protection and security', body: [
        'As the seller, Creator can see in the selling account the buyer\'s email address and some payment details. Creator uses these and any other player data it receives only to operate and support its Product, handle refunds and disputes and meet its legal duties, never for marketing without the player\'s consent, never sells them, and keeps them secure. Games must not collect payment details, passwords, sensitive data or children\'s data. Creator tells us promptly about a security problem that affects players or the Service.',
      ] },
      { h: '9. Warranties, indemnity and liability', body: [
        `Creator confirms that its Products and submissions are its own or properly licensed, accurately described, free of intentionally harmful code and lawful. Creator will cover reasonable third-party claims and direct costs caused by its breach of these promises, infringement or unlawful conduct; ${brand} will notify Creator promptly and cooperate.`,
        `Neither party is liable for unforeseeable indirect losses. Each party's total liability is limited to the greater of USD 100 or the commission ${brand} received for the affected Products in the previous 12 months, except for amounts owed, required refunds, infringement, confidentiality and data-protection breaches, indemnified claims, fraud and liability that cannot be limited. Neither party guarantees sales, rankings or revenue.`,
      ] },
      { h: '10. Confidentiality, term and termination', body: [
        'Each party keeps the other\'s non-public commercial terms, security information and personal data confidential.',
        `This agreement lasts until it ends. Creator can stop selling a Product or end the agreement at any time from the console. ${brand} can end it for a material breach after notice and a chance to fix it, or at once for serious fraud, prohibited content, security or legal risks. Existing player licences, refunds, disputes, taxes and records survive. On termination, the money in the selling account stays Creator's: the payment provider pays it out under its terms, after refunds and disputes that are still due.`,
      ] },
      { h: '11. Changes and disputes', body: [
        `We give at least 30 days' notice, by email and in the console, of a change to the commission or another material commercial term, with the option to stop selling before it applies. This agreement is governed by the laws of ${state} and applicable US federal law, subject to mandatory law. Contact ${support} first; unresolved disputes go to the competent courts in ${state}. Notices are sent to the account's verified email and shown in the console.`,
      ] },
    ];

    case 'payouts': return [
      { h: '1. Your selling account', body: [
        `To sell on ${brand} you open a selling account: an account in your own name with our payment provider, a licensed payment company. You open it from the Sales page of the creator console, under the provider's own agreement. Players pay into it directly, and the provider pays your balance out to your bank. ${op} never holds your money.`,
        { rows: [
          ['Who can open one', 'Individual creators aged 18 or over, in their own legal name (companies, studios and other entities are not accepted)'],
          ['Countries', sellerCountries],
          ['Prices and sales', 'US dollars (USD)'],
          ['Payouts', 'To your own bank account, in the currencies the payment provider supports in your country'],
        ] },
        'You need a valid creator license to open a selling account. Once it is open it stays yours: when a license ends, you keep the account, its balance, its payouts and its tax forms.',
      ] },
      { h: '2. What happens to each sale', body: [
        { list: [
          'The player pays the price you set in US dollars, or its equivalent in their own currency where checkout offers it.',
          'Our commission, set out in the Creator Distribution Agreement, is taken from the payment at once. The payment provider\'s processing fee is taken from your account too; it depends on the card, the country and the currency, and your account shows it for each payment.',
          'The rest is added to the balance of your selling account. The payment provider pays the balance out to your bank on the schedule shown in your account. A first payout usually takes longer.',
        ] },
        'Changes to our commission are never applied to orders already placed. Awards from official events are not sales: a cash award is paid separately under that event\'s Official Rules and does not go through your selling account.',
      ] },
      { h: '3. Checks and restrictions', body: [
        'The payment provider checks your identity, your bank account and your tax details itself, and screens them against sanctions lists. You enter these details on its own pages: we do not receive your documents, bank details or tax numbers. We keep only the account\'s reference, its country and whether it can take payments. Until the provider has what it needs, players cannot buy from you.',
        'Do not give false information, open an account for someone else, or buy your own products to move money. The payment provider may ask for more information, delay payouts, or limit or close an account under its own terms. Settle that with it directly; we help where we can.',
        'We may stop new sales of your products for fraud or payment-risk reviews, unusually many refunds or disputes, sanctions, a breach of our rules or a legal order. We tell you why where the law allows, and you can ask for a review from the Sales page. We never take money out of your selling account for this.',
        'Opening your selling account from the creator console needs two-factor sign-in or a passkey. If you tell us that you did not make a change to your sign-in email, we lock the way into the selling account until we have confirmed who you are.',
      ] },
      { h: '4. Refunds, disputes and negative balances', body: [
        { list: [
          'Refunds: we decide refunds under the Refund Policy, including refunds after we take a product down for a serious violation or buyer harm. They are paid from your selling account, and we give back our commission on the refunded amount. The payment provider may keep its processing fee. You can also refund a sale yourself, from a buyer\'s help request in the creator console or in your selling account.',
          'Disputes: when a player disputes a payment with their bank, the payment provider takes the disputed amount and its dispute fee from your selling account, and you answer the dispute there. We send you the facts we have about the sale. If you win, the amount comes back to you. If you lose, we give back our commission on the part that was lost.',
          'Negative balances: refunds and disputes can take your balance below zero. The payment provider recovers that from later sales or from your bank account under its own terms, and may hold payouts until it is settled. We neither pay nor collect negative balances.',
        ] },
      ] },
      { h: '5. Taxes', body: [
        'You are the seller, so you are responsible for the taxes on your sales and your income. The payment provider asks for the tax details it needs and issues tax forms such as Form 1099-K where US law requires them; you find them in your selling account. We do not withhold income tax from your sales. We cannot give tax advice: ask a professional if you are not sure what you owe.',
      ] },
      { h: '6. Leaving, closed accounts and questions', body: [
        `You can stop selling at any time. When your ${brand} account or the Creator Distribution Agreement ends, the money in your selling account stays yours, and the payment provider pays it out under its terms once refunds and disputes that are still due are settled. If the provider rejects or closes your selling account, we cannot overrule it; contact it through your account, or write to ${support}.`,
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
          'Creators: projects, uploaded files, versions, verification screenshots, listings and agent connections. For creators who sell: the country they declared, agreement acceptance, the reference and country of their selling account, whether it can take payments, and their sales. The identity, bank and tax details our payment provider asks for go straight to it; we do not receive them. For winners of a cash award in an official event: the legal name, the country, the tax form given and the payment record.',
          'Device, coarsely: the kind of device and the browser family, plus IP addresses in short-lived security logs. No exact browser version and no fingerprinting.',
          'Ad measurement, only if you allow it: the ID of the Reddit ad click that brought you here, the campaign name, when you agreed and the age you confirmed.',
          `What you send us: messages to support or to ${legal}, reports and appeals.`,
        ] },
      ] },
      { h: '3. Why we use it', body: [
        'To run your account; let you play and buy games; deliver purchases, handle refunds and disputes; let creators sell; collect our commission; pay awards from official events; show creators how their games are played; check games for safety and originality; prevent fraud and abuse; answer you; and meet legal, tax and accounting duties.',
        'Where the GDPR or similar laws apply, we rely on: performing our contract with you (your account, purchases, selling); legal obligations (tax, accounting, sanctions, consumer rights); our legitimate interests in security, fraud prevention, moderation, reliability and improving the Service, balanced against your rights; and your consent where it is required, which you can withdraw at any time.',
        'We do not sell personal information for money and do not show third-party ads. We share information with an ad network only if you allow ad measurement, and we rely on your consent for it. Some laws call this sharing for targeted advertising; you can withdraw your consent at any time on the Cookie Policy page. We do not use your content or data to train AI models unrelated to running the Service.',
      ] },
      { h: '4. Who we share it with', body: [
        { list: [
          'Hosting and AI: Cloudflare runs the Service and the games, sends our emails, and runs the automated checks of uploaded games as well as the AI features for creator tools, player assistance, and support and report triage.',
          'Payments: our licensed payment processor processes payments and refunds, checks for fraud, calculates tax and shows local currencies at checkout. It may collect personal data, including through cookies and similar technologies on its checkout page, such as transaction data and information about the device and browser you pay with, and uses it to provide its services to us and to the creators you buy from, including fraud prevention and detection, authentication and analytics about how its services perform, under its own privacy policy.',
          'Creators\' selling accounts: our payment provider opens and runs the selling accounts of creators who sell, checks their identity, bank and tax details, and pays them out, under its own privacy policy. To open the account, we send it the creator\'s email address, display name, country, account ID and a link to their public profile.',
          `Creators you buy from: the payment for a game, gift or build skill goes to its creator's own selling account. As the seller, the creator can see there your email address, your billing details and limited card information, such as the card brand, last four digits and country. They may use these only to support, refund and account for the sale. Payments for creator licenses go to ${op} and are not shared with creators.`,
          'Creators of games you play: they see aggregated play statistics for their own games.',
          'Award payments: the bank or payment service we use to send a cash award receives the winner\'s name and account details.',
          'Games and other players: a game you play receives your player name and a player id; your reviews and leaderboard entries show your public name.',
          'Friends: your friends see your status and, unless you hide it in your privacy settings, which game you are playing and for how long. People can find you by your friend code, and by your name if you allow it.',
          'Ad measurement, only if you allow it: Reddit receives the ad click\'s ID, a hashed form of your email address, and the fact and time that you created an account, first played, first published a game or paid, with the amount. Reddit can match this to a Reddit account and uses it under its own privacy policy, including to improve its ads. It does not receive your name, card details or the games you play.',
          'Advisers, authorities and successors: our professional advisers; authorities and rights holders when the law requires it or to protect people and the Service; and a buyer if the Service is sold, subject to this policy.',
        ] },
      ] },
      { h: '5. How long we keep it', body: [
        'We keep account and gameplay data while your account is open. When you delete your account on your Account page, your email, name, saves, stats, scores, reviews, security check records and trial launch records are deleted or cleared at once. To prevent free-trial, coupon, self-referral and refund abuse across deleted and recreated accounts, we retain non-reversible salted cryptographic hashes of your email address and payment card fingerprint (never your plaintext email or card details) along with minimal abuse-prevention counters (such as your recent 30-day refund count and any enforcement flag). Purchase, payment, award and tax records are kept, no longer linked to your name or email where possible, as long as the law requires, usually up to 7 years. Security logs are kept for a short time.',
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
        `${op} is based in the United States, and our providers process information in other countries too. Where the law requires it, we use safeguards such as standard contractual clauses; ask ${legal} for details. We protect information with encryption in transit and access limited to those who need it, but no service can guarantee absolute security.`,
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
