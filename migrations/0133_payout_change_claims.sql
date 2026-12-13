-- Money review v1 P1-24, P1-25, P2-09 (src/payout-delegation.ts).
-- A change being applied is 'applying' (claimed before anything changes), so a confirm and a reject cannot both win.
-- One change of a kind waits per owner: older duplicates are voided, then a unique index keeps it so.
-- recipient_retired_at: when the new recipient of a closed, unconfirmed account change was deactivated (or found in use);
-- NULL on such a change means the cleanup job still owes it.
ALTER TABLE payout_changes ADD COLUMN recipient_retired_at INTEGER;
UPDATE payout_changes SET recipient_retired_at = COALESCE(decided_at, created_at) WHERE status NOT IN ('pending', 'applying');
UPDATE payout_changes SET status = 'void', decided_at = created_at, note = 'Replaced by a newer change'
  WHERE status = 'pending' AND EXISTS (SELECT 1 FROM payout_changes n WHERE n.owner_id = payout_changes.owner_id AND n.kind = payout_changes.kind
    AND n.status = 'pending' AND (n.created_at > payout_changes.created_at OR (n.created_at = payout_changes.created_at AND n.id > payout_changes.id)));
CREATE UNIQUE INDEX payout_changes_one_open ON payout_changes(owner_id, kind) WHERE status IN ('pending', 'applying');
CREATE INDEX payout_changes_retire ON payout_changes(decided_at) WHERE kind = 'account' AND recipient_retired_at IS NULL AND status IN ('rejected', 'expired', 'void');
