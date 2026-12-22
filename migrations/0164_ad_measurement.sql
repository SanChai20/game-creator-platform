-- Ad conversion measurement (src/ads.ts, docs/ad-measurement.md). Rows exist only for people who arrived from an ad AND
-- agreed to ad measurement; both tables stay empty while no ad network is configured.
-- network is 'reddit' for now; another ad network would be another value, not another table.
CREATE TABLE ad_attribution (
  user_id TEXT NOT NULL,
  network TEXT NOT NULL,
  click_id TEXT NOT NULL,                       -- the ad network's own id of the click (Reddit: rdt_cid)
  utm_source TEXT,
  utm_medium TEXT,
  utm_campaign TEXT,
  utm_content TEXT,
  landed_at INTEGER NOT NULL,                   -- when the ad click arrived; the latest click wins
  consent_at INTEGER NOT NULL,                  -- when the person agreed
  consent_age INTEGER NOT NULL,                 -- the age they said they had reached when they agreed
  PRIMARY KEY (user_id, network)
);
CREATE INDEX ad_attribution_landed ON ad_attribution(network, landed_at);

-- One row per conversion, made by the scheduled job from the business tables (never by the sign-up or payment code) and
-- sent to the ad network from there. The id is deterministic, so a conversion is recorded once however often the job runs.
CREATE TABLE ad_events (
  id TEXT PRIMARY KEY,                          -- <network>:<kind>:<ref>
  network TEXT NOT NULL,
  kind TEXT NOT NULL,                           -- sign_up | first_play | first_publish | purchase
  user_id TEXT NOT NULL,
  ref TEXT NOT NULL,                            -- the user, or the purchase, skill purchase or license payment
  click_id TEXT NOT NULL,                       -- emptied once the event is sent or given up
  utm_campaign TEXT,
  value_pence INTEGER,                          -- purchases: what was paid, GBP pence
  occurred_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',       -- pending | sending | sent | skipped (refunded or too old) | dead
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL,
  error TEXT,
  created_at INTEGER NOT NULL,
  sent_at INTEGER
);
CREATE INDEX ad_events_due ON ad_events(status, next_at);
CREATE INDEX ad_events_user ON ad_events(user_id);

-- The sign-up link is often opened in another browser than the one the ad opened: the agreed ad click travels with it.
ALTER TABLE signup_links ADD COLUMN ad TEXT;
