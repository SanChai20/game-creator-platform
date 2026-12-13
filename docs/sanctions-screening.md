# US sanctions screening

Owner's decision, 2026-12-13. Code: `src/sanctions.ts` (storage, refresh, holds), `src/sanctions-core.ts` (parsing and
matching), migration `0118_sanctions.sql`, tests `tests/sanctions.mjs`. Admin: Money, Sanctions screening.

## The lists

OFAC's SDN list and consolidated (non-SDN) lists, from the Treasury's Sanctions List Service exports
(`https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/` `SDN.CSV`, `ALT.CSV`, `ADD.CSV`,
`CONS_PRIM.CSV`, `CONS_ALT.CSV`, `CONS_ADD.CSV`), with the older `www.treasury.gov/ofac/downloads/` paths as a fallback.
Free, no key. The daily cron downloads them; when the SHA-256 of the files is unchanged nothing is stored. A changed copy
is written in full as a new version, made current, the old version removed, and every creator with payout details is
screened again. Until a first copy exists, the 10-minute cron tries once an hour. A download with fewer than 3,000 SDN
or 50 consolidated entries is taken for a broken one and the stored copy is kept. After 3 days without a successful
refresh the admins get one mail a day; the stored copy keeps being used.

## When a creator is screened

When they link a payout account, before a withdrawal is requested, before its transfer is created, before it is funded,
and after every list change. Names screened: legal name, the payout account holder, and the name the payout provider
resolved. Countries: the creator's country and the payout account's country.

## What counts as a match

A name alone never holds anyone. A match needs both:

1. **The name**: every word of the shorter name (at least two words) has its own close partner in the listed name
   (Jaro-Winkler at least 0.92 per word, 0.95 together; words of three letters or fewer must be equal; a word may differ
   by at most a letter or two in length), and the shorter name covers at least half of the listed one. Order, accents,
   punctuation, titles, particles (al, bin, van ...) and company forms (Ltd, LLC ...) are ignored. One-word names must be
   identical. People are screened against individuals, companies against entities.
2. **A country**: one of the creator's countries is a country the entry is tied to (address, nationality, citizenship,
   place of birth or registration in OFAC's remarks).

Both: withdrawals are held (`sanctions_review`, no deadline) and the admins are mailed. Name only: recorded as "Recorded
only", nothing held. An admin clears a match ("Not this person", with a note) or confirms it (withdrawals stay held).
A cleared match is not raised again unless the listed entry or the creator's name changes. Nothing is rejected
automatically.

With no list stored, a live deployment holds withdrawals (`sanctions_list_unavailable`); a sandbox goes on.
