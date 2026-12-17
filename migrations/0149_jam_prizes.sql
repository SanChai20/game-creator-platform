-- 1. 扩展 jams：支持免费入场通行证、评选模式、审计窗、最低游玩时长、官方规则与不可变冻结状态
ALTER TABLE jams ADD COLUMN allow_free_entry INTEGER NOT NULL DEFAULT 0 CHECK (allow_free_entry IN (0, 1));
ALTER TABLE jams ADD COLUMN judging_mode TEXT NOT NULL DEFAULT 'community' CHECK (judging_mode IN ('community', 'hybrid', 'jury', 'telemetry'));
ALTER TABLE jams ADD COLUMN audit_hours INTEGER NOT NULL DEFAULT 0 CHECK (audit_hours >= 0);
ALTER TABLE jams ADD COLUMN min_play_seconds INTEGER NOT NULL DEFAULT 30 CHECK (min_play_seconds >= 0);
ALTER TABLE jams ADD COLUMN official_rules_url TEXT;
ALTER TABLE jams ADD COLUMN results_status TEXT NOT NULL DEFAULT 'open' CHECK (results_status IN ('open', 'auditing', 'jury_review', 'frozen'));
ALTER TABLE jams ADD COLUMN results_frozen_at INTEGER;
ALTER TABLE jams ADD COLUMN results_frozen_by TEXT;

-- 2. 扩展 jam_entries（WITHOUT ROWID）：截止冻结版本、团队快照与取消资格记录
ALTER TABLE jam_entries ADD COLUMN locked_version INTEGER;
ALTER TABLE jam_entries ADD COLUMN locked_members_json TEXT;
ALTER TABLE jam_entries ADD COLUMN disqualified_at INTEGER;
ALTER TABLE jam_entries ADD COLUMN disqualified_reason TEXT;

-- 3. 扩展 jam_votes（WITHOUT ROWID）：仅内部反作弊审计字段（永不对外返回）
ALTER TABLE jam_votes ADD COLUMN ip_hash TEXT;
ALTER TABLE jam_votes ADD COLUMN ua_hash TEXT;
ALTER TABLE jam_votes ADD COLUMN play_seconds INTEGER NOT NULL DEFAULT 0 CHECK (play_seconds >= 0);

-- 4. 官方评审团、独立评委标识（满足 UK ASA Rule 8.26）与双模式评分表（全量 Rubric + Plackett-Luce 批次排序）
CREATE TABLE jam_judges (
  jam_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  is_independent INTEGER NOT NULL DEFAULT 0 CHECK (is_independent IN (0, 1)),
  added_by TEXT NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (jam_id, user_id)
);
CREATE TABLE jam_jury_scores (
  jam_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  judge_id TEXT NOT NULL,
  criterion TEXT NOT NULL,
  score INTEGER NOT NULL CHECK (score BETWEEN 1 AND 5),
  note TEXT,
  at INTEGER NOT NULL,
  PRIMARY KEY (jam_id, project_id, judge_id, criterion)
);
CREATE TABLE jam_jury_rankings (
  jam_id TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  judge_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  rank_pos INTEGER NOT NULL CHECK (rank_pos >= 1),
  note TEXT,
  at INTEGER NOT NULL,
  PRIMARY KEY (jam_id, batch_id, judge_id, project_id),
  UNIQUE (jam_id, batch_id, judge_id, rank_pos)
);

-- 5. 奖品槽位配置（服务端硬校验：除社区 badge 外，一切平台权益/商业凭证/官方 game_key/现金奖品仅允许 jams.featured = 1）
CREATE TABLE jam_prizes (
  id TEXT PRIMARY KEY,
  jam_id TEXT NOT NULL,
  slot_key TEXT NOT NULL,
  track TEXT NOT NULL,
  recipient_role TEXT NOT NULL DEFAULT 'creator' CHECK (recipient_role IN ('creator', 'player')),
  rank_from INTEGER NOT NULL CHECK (rank_from >= 1),
  rank_to INTEGER NOT NULL CHECK (rank_to >= rank_from),
  kind TEXT NOT NULL CHECK (kind IN ('badge', 'license_term', 'license_lifetime', 'spotlight', 'main_shelf', 'storage_boost', 'assistant_boost', 'commission_promo', 'subsidy_pool', 'game_key', 'cash_gbp')),
  label_i18n TEXT NOT NULL,
  amount_pence INTEGER NOT NULL DEFAULT 0 CHECK (amount_pence >= 0),
  config_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  UNIQUE (jam_id, slot_key)
);
CREATE INDEX jam_prizes_jam ON jam_prizes(jam_id, track);

-- 6. 不可变榜单冻结快照（jam.results_status = 'frozen' 后永不改写，固化多维度分与多赛道名次）
CREATE TABLE jam_results_snapshot (
  jam_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  frozen_version INTEGER,
  raw_voters INTEGER NOT NULL CHECK (raw_voters >= 0),
  valid_voters INTEGER NOT NULL CHECK (valid_voters >= 0),
  flagged_voters INTEGER NOT NULL CHECK (flagged_voters >= 0),
  community_raw REAL,
  community_bayes REAL,
  jury_score REAL,
  untrimmed_jury_mean REAL,
  final_score REAL,
  criteria_scores_json TEXT NOT NULL DEFAULT '{}',
  track_ranks_json TEXT NOT NULL DEFAULT '{}',
  telemetry_plays INTEGER NOT NULL DEFAULT 0 CHECK (telemetry_plays >= 0),
  telemetry_seconds INTEGER NOT NULL DEFAULT 0 CHECK (telemetry_seconds >= 0),
  rank INTEGER CHECK (rank IS NULL OR rank >= 1),
  audit_flags TEXT NOT NULL DEFAULT '[]',
  frozen_at INTEGER NOT NULL,
  PRIMARY KEY (jam_id, project_id)
);
CREATE INDEX jam_results_snapshot_rank ON jam_results_snapshot(jam_id, rank) WHERE rank IS NOT NULL;

-- 7. 具体中奖实例与发奖状态机（同时支持创作者作品奖与玩家/投票者奖，含精准冻结 hold_free_pence 与 'held' 状态）
CREATE TABLE jam_awards (
  id TEXT PRIMARY KEY,
  jam_id TEXT NOT NULL,
  prize_id TEXT NOT NULL REFERENCES jam_prizes(id),
  project_id TEXT,
  user_id TEXT NOT NULL,
  recipient_role TEXT NOT NULL DEFAULT 'creator' CHECK (recipient_role IN ('creator', 'player')),
  rank INTEGER CHECK (rank IS NULL OR rank >= 1),
  kind TEXT NOT NULL CHECK (kind IN ('badge', 'license_term', 'license_lifetime', 'spotlight', 'main_shelf', 'storage_boost', 'assistant_boost', 'commission_promo', 'subsidy_pool', 'game_key', 'cash_gbp')),
  amount_pence INTEGER NOT NULL DEFAULT 0 CHECK (amount_pence >= 0),
  hold_free_pence INTEGER NOT NULL DEFAULT 0 CHECK (hold_free_pence >= 0),
  config_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'awaiting_claim', 'checking', 'held', 'fulfilled', 'fallback_fulfilled', 'expired', 'revoked')),
  claim_due_at INTEGER,
  claimed_at INTEGER,
  fulfilled_at INTEGER,
  revoked_at INTEGER,
  revoked_reason TEXT,
  ledger_event_key TEXT UNIQUE,
  clawback_event_key TEXT UNIQUE,
  evidence_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (recipient_role = 'player' OR project_id IS NOT NULL)
);
CREATE UNIQUE INDEX jam_awards_project_slot ON jam_awards(prize_id, project_id) WHERE project_id IS NOT NULL;
CREATE UNIQUE INDEX jam_awards_player_slot ON jam_awards(prize_id, user_id) WHERE project_id IS NULL;
CREATE INDEX jam_awards_user ON jam_awards(user_id, status);
CREATE INDEX jam_awards_project ON jam_awards(project_id, status) WHERE project_id IS NOT NULL;
CREATE INDEX jam_awards_work ON jam_awards(status, updated_at) WHERE status IN ('pending', 'awaiting_claim', 'checking', 'held');

-- 8. 免费官方赛参赛通行证（No Purchase Necessary：单项目原子绑定 + 生命周期状态机）
CREATE TABLE jam_publish_passes (
  id TEXT PRIMARY KEY,
  jam_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  project_id TEXT,
  status TEXT NOT NULL DEFAULT 'issued' CHECK (status IN ('issued', 'bound', 'consumed', 'revoked', 'expired')),
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  UNIQUE (jam_id, user_id),
  UNIQUE (project_id)
);
CREATE INDEX jam_publish_passes_user_proj ON jam_publish_passes(user_id, project_id, expires_at);

-- 9. 限时流量/降佣/补贴权益（支持 pending_activation 可激活凭证、500 bps 硬底线、撤后重发、原置顶保护与商业促销 DB 级互斥；cap_pence 仅卡在 promo_holds 预占，匹配 migrations/0063_coupons.sql 防失败退款/争议胜诉/迟到异步结算崩溃）
CREATE TABLE project_promos (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  award_id TEXT REFERENCES jam_awards(id),
  kind TEXT NOT NULL CHECK (kind IN ('spotlight', 'commission_bps', 'subsidy_pool')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('pending_activation', 'active', 'expired', 'revoked')),
  value_int INTEGER NOT NULL CHECK (value_int >= 0),
  cap_pence INTEGER NOT NULL DEFAULT 0 CHECK (cap_pence >= 0),
  spent_pence INTEGER NOT NULL DEFAULT 0 CHECK (spent_pence >= 0),
  activate_by INTEGER,
  duration_days INTEGER CHECK (duration_days IS NULL OR duration_days > 0),
  starts_at INTEGER,
  ends_at INTEGER,
  previous_featured INTEGER NOT NULL DEFAULT 0 CHECK (previous_featured IN (0, 1)),
  revoked_at INTEGER,
  CHECK (starts_at IS NULL OR ends_at IS NULL OR ends_at > starts_at),
  CHECK (status != 'active' OR (starts_at IS NOT NULL AND ends_at IS NOT NULL)),
  CHECK (kind != 'commission_bps' OR value_int >= 500)
);
CREATE UNIQUE INDEX project_promos_award_active ON project_promos(award_id) WHERE award_id IS NOT NULL AND revoked_at IS NULL;
CREATE UNIQUE INDEX project_promos_commercial_active
  ON project_promos(project_id)
  WHERE kind IN ('commission_bps', 'subsidy_pool') AND status = 'active' AND revoked_at IS NULL;
CREATE INDEX project_promos_active ON project_promos(project_id, kind, ends_at) WHERE status = 'active' AND revoked_at IS NULL;

-- 10. 促销预算结账预占表（镜像 src/coupons.js coupon_holds，彻底关闭弃单预算耗尽 DoS）
CREATE TABLE promo_holds (
  id TEXT PRIMARY KEY,
  promo_id TEXT NOT NULL REFERENCES project_promos(id),
  order_id TEXT NOT NULL UNIQUE REFERENCES orders(id),
  user_id TEXT NOT NULL,
  held_pence INTEGER NOT NULL CHECK (held_pence >= 0),
  expires_at INTEGER NOT NULL,
  session_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX promo_holds_promo ON promo_holds(promo_id, expires_at);
CREATE INDEX promo_holds_session ON promo_holds(session_id) WHERE session_id IS NOT NULL;

-- 11. 账户级限时配额权益表（支撑 per-user assistant_boost，驱动 src/assistant.ts:48）
CREATE TABLE user_perks (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  award_id TEXT REFERENCES jam_awards(id),
  kind TEXT NOT NULL CHECK (kind IN ('assistant_boost')),
  value_int INTEGER NOT NULL CHECK (value_int > 0),
  starts_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL,
  revoked_at INTEGER,
  CHECK (ends_at > starts_at)
);
CREATE UNIQUE INDEX user_perks_award_active ON user_perks(award_id) WHERE award_id IS NOT NULL AND revoked_at IS NULL;
CREATE INDEX user_perks_active ON user_perks(user_id, kind, ends_at) WHERE revoked_at IS NULL;

-- 12. 扩展现有订单/提现/许可表：促销溯源、严格隔离 'royalty'/'prize' 提现池（禁 'mixed'）与可逆年卡时长
ALTER TABLE orders ADD COLUMN promo_id TEXT REFERENCES project_promos(id);
ALTER TABLE payouts ADD COLUMN payout_kind TEXT NOT NULL DEFAULT 'royalty' CHECK (payout_kind IN ('royalty', 'prize'));
ALTER TABLE payouts ADD COLUMN award_id TEXT REFERENCES jam_awards(id);
CREATE INDEX payouts_user_kind ON payouts(user_id, payout_kind, status);
ALTER TABLE payments ADD COLUMN duration_days INTEGER CHECK (duration_days IS NULL OR duration_days > 0);
