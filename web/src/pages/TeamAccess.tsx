// Members' access on a project (owner decisions 2026-12-13, docs/collaboration.md "Who may do what"): the owner and admins
// may do everything; every other member has none / read only / edit per feature area, plus two switches. The server
// (src/collab-core.ts NEEDS) is the rule; this file only shows it and lets owners and admins fill the grid in.
import { Badge, Button, Segmented, Switch, Label } from '../ui';
import { locale, t } from '../lib';

export type Area = 'dev' | 'store' | 'buyers' | 'data' | 'pricing' | 'finance';
export const AREAS: Area[] = ['dev', 'store', 'buyers', 'data', 'pricing', 'finance'];
export type Perms = Record<Area, number> & { merge: boolean; publish: boolean };
export type Kind = 'owner' | 'admin' | 'member';
/** What /collab/projects/:id answers about the caller: the same table the server checks. */
export interface AccessView { kind: Kind; perms: Perms; areas: Area[]; can: Record<string, boolean>; summary: string }

export const NO_PERMS: Perms = { dev: 0, store: 0, buyers: 0, data: 0, pricing: 0, finance: 0, merge: false, publish: false };

export const areaName = (a: Area) => ({
  dev: t('Development', '开发'), store: t('Store and community', '商店与社区'), buyers: t('Buyer messages', '买家留言'),
  data: t('Data', '数据'), pricing: t('Pricing and promotions', '定价与促销'), finance: t('Finance', '财务'),
}[a]);
const areaHelp = (a: Area) => ({
  dev: t('Read: versions, branches, change requests, files, previews. Edit: also works on branches, deploys previews, opens and reviews change requests.', '只读：版本、分支、变更请求、文件、试玩预览。可改：还可在分支上工作、部署预览、发起和审查变更请求。'),
  store: t('Read: store page draft, reviews and discussions, wishlists, playtest results. Edit: also edits the store page, replies and moderates as the game, posts devlogs, runs playtests.', '只读：商店页草稿、评价与讨论、愿望单、试玩招募结果。可改：还可改商店页、以游戏名义回复和管理社区、发玩家动态、开关试玩招募。'),
  buyers: t('Read: this game\'s buyer conversations and the order each is about. Edit: also replies and asks for refunds.', '只读：本游戏的买家对话及对应订单。可改：还可回复、提交退款申请。'),
  data: t('Plays, play time, retention, players online, errors players hit. Never any money.', '游玩次数、时长、留存、在线人数、玩家遇到的错误。不含任何金额。'),
  pricing: t('Read: prices, sales, trials, discount codes. Edit: also changes them.', '只读：价格、特价、试玩设置、折扣码。可改：还可修改。'),
  finance: t('Read: this game\'s sales, orders and refunds only. Edit: also prepares payout and tax details for the owner to confirm, and with buyer messages edit, refunds directly. Only the owner gives finance edit.', '只读：仅本游戏的销售、订单和退款。可改：还可代所有者准备收款与税务资料（所有者确认后生效），同时有买家留言可改时可直接退款。只有所有者能给出财务可改。'),
}[a]);
const levelName = (l: number) => [t('None', '无'), t('Read only', '只读'), t('Edit', '可改')][l] || '';

/** Quick fill (sanchai 2026-12-13): only fills the grid in, nothing is saved as a role. */
export const presetName = (k: string) => ({ developer: t('Developer', '开发'), operations: t('Operations', '运营'), support: t('Support', '客服'), viewer: t('Data only', '只看数据') }[k] || k);

export function accessSummary(kind: Kind, perms: Perms): string {
  if (kind === 'owner') return t('Owner: everything', '所有者：全部权限');
  if (kind === 'admin') return t('Admin: every area, publishing, managing members', '管理员：全部功能区、发布、管理成员');
  const parts = AREAS.filter((a) => perms[a] > 0).map((a) => `${areaName(a)} ${levelName(perms[a])}`);
  if (perms.merge) parts.push(t('may merge into main', '可合并到 main'));
  if (perms.publish) parts.push(t('may publish', '可发布上线'));
  return parts.length ? parts.join(' · ') : t('Overview and team only', '仅概览和团队');
}

/** What the member will see in the project, for the line under the grid. */
export function seesLine(kind: Kind, perms: Perms): string {
  if (kind !== 'member') return t('Everything in the project.', '项目里的全部内容。');
  const parts = [t('Overview', '概览'), ...AREAS.filter((a) => perms[a] > 0).map((a) => perms[a] === 1 && a !== 'data' ? `${areaName(a)} (${t('read only', '只读')})` : areaName(a)), t('Team', '团队')];
  // joined the way the reader's language lists things (English "A, B and C", Chinese "A、B和C"), not with a
  // Chinese enumeration comma in every language (review 2026-12-19 F3)
  try { return new Intl.ListFormat(locale(), { style: 'long', type: 'conjunction' }).format(parts); } catch { return parts.join(' · '); }
}

export function AccessBadge({ kind, title }: { kind: Kind; title?: string | null }) {
  if (kind === 'owner') return <Badge tone="accent" dot={false}>{t('Owner', '所有者')}</Badge>;
  if (kind === 'admin') return <Badge tone="accent" dot={false}>{t('Admin', '管理员')}</Badge>;
  return <Badge tone="neutral" dot={false}>{title || t('Member', '成员')}</Badge>;
}

/**
 * The permission grid of the invite and edit dialogs. `actor` decides what may be given: only the owner names admins and
 * gives finance edit (an admin may keep a member's finance edit as it is, never add it).
 */
export function PermGrid({ kind, perms, onChange, actor, presets, keepFinanceEdit }: {
  kind: Kind; perms: Perms; onChange: (kind: Kind, perms: Perms) => void; actor: Kind;
  presets?: Record<string, Perms>; keepFinanceEdit?: boolean;
}) {
  const set = (k: keyof Perms, v: number | boolean) => {
    const next = { ...perms, [k]: v } as Perms;
    if (k === 'dev' && v !== 2) next.merge = false;
    onChange('member', next);
  };
  // every area shows the same three levels so the controls line up in one column (sanchai 2026-12-14); a level that
  // can't be given stays visible, greyed out, with the reason
  const levels = (a: Area): ([string, string] | [string, string, string])[] => [0, 1, 2].map((l) => {
    if (a === 'data' && l === 2) return [String(l), levelName(l), t('Data is read only: it never shows money.', '数据只有只读：它不含任何金额。')];
    if (a === 'finance' && l === 2 && actor !== 'owner' && !keepFinanceEdit) return [String(l), levelName(l), t('Only the owner gives finance edit.', '只有所有者能给出财务可改。')];
    return [String(l), levelName(l)];
  });
  return (
    <div className="hc-col" style={{ gap: 12 }}>
      <div className="ap-perm-grid">
        {actor === 'owner' && (
          <label className="ap-perm-row">
            <Label help={t('Admins may do everything in the project except naming admins, giving finance edit, confirming payout and tax changes, and deleting it. Only you name admins.', '管理员可在项目里做所有事，但不能任命管理员、给出财务可改、确认收款与税务改动、删除项目。只有你能任命管理员。')}>{t('Admin', '管理员')}</Label>
            <Switch checked={kind === 'admin'} onChange={(e) => onChange(e.target.checked ? 'admin' : 'member', perms)} />
          </label>
        )}
        {kind === 'member' && <>
          {presets && (
            <div className="ap-perm-row ap-perm-stack ap-perm-fill">
              <span className="hc-small">{t('Quick fill', '快捷填充')}</span>
              <div className="ap-perm-presets">
                {Object.entries(presets).map(([k, v]) => (
                  <Button key={k} type="button" size="sm" variant="ghost" onClick={() => onChange('member', { ...v })}>{presetName(k)}</Button>
                ))}
              </div>
            </div>
          )}
          {AREAS.map((a) => (
            <div key={a} className="ap-perm-row ap-perm-stack">
              <Label help={areaHelp(a)}>{areaName(a)}</Label>
              <Segmented className="ap-perm-seg" label={areaName(a)} options={levels(a)} value={String(perms[a])} onChange={(v) => set(a, Number(v))} />
            </div>
          ))}
          <label className="ap-perm-row">
            <Label help={t('Changes main directly (when main\'s protection allows), merges change requests, manages branches and game data. Needs development edit.', '直接修改 main（受保护规则约束）、合并变更请求、管理分支和游戏数据。需要开发可改。')}>{t('May merge into main', '可合并到 main')}</Label>
            <Switch checked={perms.merge} disabled={perms.dev !== 2} onChange={(e) => set('merge', e.target.checked)} />
          </label>
          <label className="ap-perm-row">
            <Label help={t('Publishes, rolls back, takes offline and back online, asks for the main store and enters events, under the owner\'s creator license.', '在所有者的创作者许可下发布、回滚、下线、重新上线、申请移入主商店、报名活动。')}>{t('May publish', '可发布上线')}</Label>
            <Switch checked={perms.publish} onChange={(e) => set('publish', e.target.checked)} />
          </label>
        </>}
      </div>
      <p className="hc-small">{t('They will see: {list}', '对方将看到：{list}', { list: seesLine(kind, perms) })}</p>
    </div>
  );
}
