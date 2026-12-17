// Shared types, localized labels, and badge display primitives for official and community jams & festivals.
// Follows CLAUDE.md (shared .surface-sub + Badge pills, zero accent bars) and AGENTS.md (zero vendor names).
import { getLang, Link, t } from './lib';
import { Badge, Icon } from './ui';

export interface JamBadge {
  award_id: string;
  jam_id: string;
  jam_slug: string;
  jam_title: string;
  jam_kind: 'jam' | 'festival';
  official: boolean;
  project_id: string | null;
  user_id: string;
  recipient_role: 'creator' | 'player';
  track: string;
  rank: number | null;
  kind: string;
  badge_key: string;
  label: string;
  label_i18n?: Record<string, string>;
  fulfilled_at: number | null;
}

export interface JamPrize {
  id: string;
  jam_id: string;
  slot_key: string;
  track: string;
  recipient_role: 'creator' | 'player';
  rank_from: number;
  rank_to: number;
  kind: string;
  label: string;
  label_i18n?: Record<string, string>;
  amount_pence: number;
  config?: Record<string, unknown>;
}

export interface FrozenSnapshotRow {
  jam_id?: string;
  project_id: string;
  slug: string | null;
  title: string | null;
  owner_id: string;
  author: string;
  frozen_version: number | null;
  raw_voters?: number;
  valid_voters: number;
  community_raw?: number | null;
  community_bayes: number | null;
  jury_score: number | null;
  untrimmed_jury_mean?: number | null;
  final_score: number | null;
  criteria_scores: Record<string, number>;
  track_ranks: Record<string, number>;
  telemetry_plays?: number;
  telemetry_seconds?: number;
  rank: number | null;
  frozen_at: number;
}

export interface WarmUpItem {
  project_id: string;
  slug: string;
  title: string;
  author?: string;
  cover_key?: string | null;
  voters?: number;
  played?: boolean;
  voted?: boolean;
}

export interface WarmUpState {
  required: number;
  completed: number;
  remaining?: number;
  unlocked: boolean;
  queue: WarmUpItem[];
}

export interface JamPass {
  id: string;
  jam_id: string;
  user_id: string;
  project_id: string | null;
  status: 'issued' | 'bound' | 'consumed' | 'revoked' | 'expired';
  issued_at: number;
  expires_at: number;
}

export const PRIZE_KINDS = [
  'badge',
  'license_term',
  'license_lifetime',
  'spotlight',
  'main_shelf',
  'storage_boost',
  'assistant_boost',
  'commission_promo',
  'subsidy_pool',
  'game_key',
  'cash_gbp',
] as const;

export function localizedLabel(fallback: string, i18n?: Record<string, string> | null): string {
  const l = getLang();
  return i18n?.[l] || (l === 'zh-TW' ? i18n?.zh : undefined) || i18n?.en || fallback;
}

export function prizeKindLabel(kind: string): string {
  return ({
    badge: t('Event badge', '活动徽章'),
    license_term: t('Time-limited creator license', '限时创作者许可证'),
    license_lifetime: t('Lifetime creator license', '终身创作者许可证'),
    spotlight: t('Store spotlight', '商店首页聚焦'),
    main_shelf: t('Main store shelf', '主商店货架直通'),
    storage_boost: t('Storage upgrade', '存储空间扩容'),
    assistant_boost: t('Assistant quota boost', '助手配额扩容'),
    commission_promo: t('Promotional commission rate', '限时优惠抽成'),
    subsidy_pool: t('Platform-funded sales subsidy', '平台出资销售补贴'),
    game_key: t('Official game key', '官方游戏兑换码'),
    cash_gbp: t('Official cash prize (GBP)', '官方现金奖金（GBP）'),
  } as Record<string, string>)[kind] || kind;
}

export function trackLabel(track: string): string {
  if (track === 'overall') return t('Overall', '综合总榜');
  if (track === 'players_choice') return t("Players' choice", '玩家之选');
  if (track === 'best_open_impl') return t('Best Open Implementation', '最佳开放实现');
  if (track === 'finisher') return t('Finisher', '完赛荣誉');
  if (track === 'player_explorer') return t('Festival Explorer', '游戏节探索者');
  if (track === 'player_critic') return t('Jam Connoisseur', '创作节鉴赏家');
  if (track === 'best_voter') return t('Voter of the Jam', '最佳投票者');
  if (track.startsWith('criterion:')) return track.slice('criterion:'.length);
  return track;
}

export function awardStatusLabel(status: string): [string, 'good' | 'warn' | 'bad' | 'info' | undefined] {
  return ({
    pending: [t('Processing', '发奖处理中'), 'info'],
    awaiting_claim: [t('Ready to claim', '待领取'), 'warn'],
    checking: [t('Verification in progress', '核验中'), 'warn'],
    held: [t('On hold', '暂缓核查'), 'warn'],
    fulfilled: [t('Fulfilled', '已发放'), 'good'],
    fallback_fulfilled: [t('Platform benefits applied', '已兑换平台权益'), 'good'],
    expired: [t('Expired', '已过期'), undefined],
    revoked: [t('Revoked', '已撤销'), 'bad'],
  } as Record<string, [string, 'good' | 'warn' | 'bad' | 'info' | undefined]>)[status] || [status, undefined];
}

export function rankRangeLabel(from: number, to: number): string {
  if (from === to) return `#${from}`;
  return `#${from}–#${to}`;
}

/** Compact inline pills for hero headers or entry cards. */
export function JamBadgePills({ badges, limit = 3 }: { badges?: JamBadge[] | null; limit?: number }) {
  if (!badges?.length) return null;
  const shown = badges.slice(0, limit);
  return (
    <span className="hc-row wrap" style={{ gap: 6 }}>
      {shown.map((b) => {
        const text = localizedLabel(b.label || b.badge_key, b.label_i18n);
        return (
          <Link key={b.award_id} to={`/jams/${encodeURIComponent(b.jam_slug)}`} style={{ textDecoration: 'none' }}>
            <Badge tone={b.official ? 'accent' : 'neutral'} dot={false}>
              <Icon kind={b.official ? 'trophy' : 'spark'} size={13} />
              <span>{b.rank != null ? `#${b.rank} ` : ''}{text}</span>
            </Badge>
          </Link>
        );
      })}
    </span>
  );
}

/** Full surface-sub cards displaying official & community jam awards and 13+ PlayClock player badges. */
export function JamBadgesList({ badges, empty }: { badges?: JamBadge[] | null; empty?: string }) {
  if (!badges?.length) return empty ? <p className="hc-mute hc-small">{empty}</p> : null;
  return (
    <div className="hc-col" style={{ gap: 8 }}>
      {badges.map((b) => {
        const text = localizedLabel(b.label || b.badge_key, b.label_i18n);
        return (
          <Link
            key={b.award_id}
            to={`/jams/${encodeURIComponent(b.jam_slug)}`}
            className="surface-sub hc-row"
            style={{ gap: 12, padding: '10px 14px', borderRadius: 'var(--r-ctrl, 12px)', textDecoration: 'none', color: 'inherit', alignItems: 'center' }}
          >
            <span
              aria-hidden="true"
              style={{
                width: 34,
                height: 34,
                borderRadius: 'var(--r-pill, 999px)',
                display: 'grid',
                placeItems: 'center',
                flex: 'none',
                background: b.official ? 'rgb(var(--accent-rgb) / .14)' : 'var(--fill-2, rgb(var(--text-rgb) / .08))',
                color: b.official ? 'var(--accent)' : 'var(--text-2)',
              }}
            >
              <Icon kind={b.official ? 'trophy' : 'spark'} size={16} />
            </span>
            <span className="hc-col" style={{ gap: 2, minWidth: 0, flex: 1 }}>
              <span className="hc-row wrap" style={{ gap: 6 }}>
                <b style={{ fontSize: 14 }}>{text}</b>
                {b.rank != null && <Badge tone={b.official ? 'accent' : 'neutral'} dot={false}>#{b.rank}</Badge>}
              </span>
              <span className="hc-small hc-mute" style={{ overflowWrap: 'anywhere' }}>
                {b.jam_title} · {b.official ? t('Official event', '官方活动') : t('Community event', '社区活动')}
                {b.recipient_role === 'player' ? ` · ${t('Player badge', '玩家徽章')}` : ''}
              </span>
            </span>
          </Link>
        );
      })}
    </div>
  );
}
