# Identity checks (Didit)

Creators who will be paid confirm their identity with a document and a selfie. The check is run by Didit; the code is
`src/identity.ts`, the table `identity_checks` (migration 0130). Creator-facing copy never names Didit.

## Flow

1. The creator saves payout details and completes their tax form (`tax_form_ref` on file, not rejected), then presses
   **Verify identity** on Earnings (`POST /api/console/identity`, fresh sign-in required, at most 5 checks in 30 days
   because each live check is billed; admins can grant an extra attempt with a note when needed).
2. The Worker creates a Didit session (`POST /v3/session/`, `workflow_id` = `DIDIT_WORKFLOW_ID`, `vendor_data` = the
   user id, `callback` = Creator site `/console/earnings?identity=1`) and sends the creator to its page. A started check
   is offered again for 6 days instead of creating a new one.
3. Didit sends `status.updated` to `POST /api/didit/webhook`. The body only names the session: the Worker reads the
   decision from `GET /v3/session/{id}/decision/` and applies that, so a forged or replayed delivery changes nothing.
   When `DIDIT_WEBHOOK_SECRET` is set, `X-Signature` (HMAC-SHA256 of the raw body) and `X-Timestamp` (5 minutes) are
   checked too. Checks without an outcome are read again by the scheduled job after 15 minutes, and when the creator
   opens Earnings (at most once a minute).
4. **Approved** sets `identity_status` and `tier2_status` to `approved`, `tier2_ref` to the identity reference, and the
   profile's eligibility to approved when the tax review has passed. Every real (non-fixture) creator must pass this
   check before linking a payout account or withdrawing; admins cannot approve identity by hand without a passed Didit
   session for the current payee. **Declined** lets the creator try again, and revoking a previously approved check
   holds payouts without stopping paid game sales. **In review** waits for an admin.

## Sent to an admin instead of approved

- the same document (identity reference) is on another account, or Didit's face search matched another account
  (`linked_records.same_face`); the sandbox workflow also sends duplicates to review itself;
- the identity reference is on the risk ban list;
- the account already passed an earlier identity check under a different payee or a different identity reference
  (anti-takeover check);
- the name on the document is not the legal payee name (compared as sets of words, or transliterated and AI-checked
  for non-Latin scripts; all payees are individual creators, so the ID name is always compared against `legal_name`);
- a live decision without a document number;
- the payee (name or country) changed after the check started.

Admins see each creator's checks in Admin > Payouts > Checks: outcome, document country and type, why it waits, and
**Approve** / **Decline** (with a required review note, preserving the original review reason) for a check waiting here.
A check Didit itself put in review is decided in the Didit console; its webhook brings the result back. An approved
check declined later in the Didit console takes the pass back (holding payouts and account linking without stopping
paid game sales).

## What is stored

Only the outcome, the document's issuing country and type, whether the name matched, `transliterated_doc_name` (when
the document carries a non-Latin name, for sanctions screening and operator review), and `identity_ref`: an HMAC
(`IDENTITY_REF_KEY`) of the issuing country and the national number (else the document number). No document number,
date of birth, raw non-Latin name or image is stored. Never rotate `IDENTITY_REF_KEY`: bans and duplicate detection
depend on it. Sandbox sessions finished by simulation carry no document and get `idv:sandbox:<session>`.

When a creator is banned (`banCreator`, src/risk-admin.ts), their checked face and document also go on Didit's blocklist
(`POST /v3/blocklist/add/`), so a new account with them is declined by Didit.

## Configuration

| Name | Kind | Value |
| --- | --- | --- |
| `DIDIT_API_KEY` | secret | API key of the Didit application (sandbox on gcp-staging, live in production) |
| `DIDIT_WORKFLOW_ID` | secret | the workflow's stable id (Basic KYC: OCR, liveness, face match, IP analysis) |
| `IDENTITY_REF_KEY` | secret | random, 32+ bytes, never rotated |
| `DIDIT_WEBHOOK_SECRET` | secret, optional | signing secret of the webhook destination |
| `DIDIT_API_BASE` | var, optional | defaults to `https://verification.didit.me` |

Without the first three, Earnings cannot start live identity checks and real creators remain unable to link a payout
account until Didit is configured.

The Didit workflow settings used (set in the Didit console or with the Didit MCP): minimum age 18 from the document
(decline below), `duplicated_user_action`, `document_selfie_duplicated_face_action` and
`face_liveness_possible_duplicated_face_action` = REVIEW, no AML (sanctions are screened here, src/sanctions.ts). The
webhook destination: URL `<public origin>/api/didit/webhook`, version v3, event `status.updated`.

## Documents

Didit's Basic KYC workflow accepts mainland China resident identity cards, Chinese passports, Hong Kong identity cards
and passports, and Macau resident cards and passports, with Latin-script names preferred. Didit does not list the
Mainland Travel Permit for Hong Kong and Macao Residents as a separate document type; Hong Kong and Macau residents use
their identity or resident card or passport.
