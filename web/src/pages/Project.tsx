// Project workspace (/console/p/:id, /selling, /community): Creator .ap-head + .ap-split + Key Colour picker.
import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import { usePlayClock } from '../play-clock';
import { ago, api, bytes, date, needsIsolation, dateTime, Fail, genreName, Link, navigate, num, playTime, series, Stars, t, usd, useAct, useApp, useData, count } from '../lib';
import { withPlayLang, type Orientation, type StageCtl } from '../player';
import { Badge, Bars, Button, Card, ChartBlock, CheckRow, EmptyState, Fold, Help, Icon, Input, KEY_COLORS, KeyValue, Label, ListPager, Modal, Notice, Stat, StatusBadge, Switch, Table, Textarea, keyColorFor, setChosenKeyColor, setStoredProjectKeyColor } from '../ui';
import { Sk, Skeleton, SkBars, SkBtn, SkLines, SkT, SkTable, SkText } from '../ui/skeleton';
import { eventDetail, eventKind, stageText } from '../event-text';
import { ask } from '../ask';
import { DeviceSwitch, PreviewSize, usePreviewScreen } from '../preview-tools';
import { CaptureButtons, FeedbackEditor, FeedbackQueue, FeedbackQueueSkeleton, type Shot } from '../feedback';
import { MemberOverview } from './ProjectMember';
import type { AccessView } from './TeamAccess';
import { ProjectIdentity } from './ProjectIdentity';
import { CompatSection, useCompat, type GameCompat } from '../compat-ui';
import { AgeBadge, ageLabel } from '../meta-ui';
import { TestPlayers } from '../test-bots';
import { DevlogCard, DevlogCardSkeleton } from '../devlog-ui';
import { ComingSoonCard, ComingSoonCardSkeleton } from '../wishlist-ui';
import { PlaytestCard, PlaytestCardSkeleton } from '../playtest-ui';
import { CouponsCard, CouponsCardSkeleton } from '../coupon-ui';
import { BundlesCard, BundlesCardSkeleton } from '../bundle-ui';
import { PublishElsewhereCard, PublishElsewhereCardSkeleton } from '../export-ui';
import { CoverUpload } from '../cover-ui';
import { UploadBuildCard, UploadBuildCardSkeleton } from '../upload-build';
import { versionFileCount, versionNumber } from '../ux-helpers';
import { PlayerFeaturesCard, PlayerFeaturesCardSkeleton } from '../player-features-ui';
import { processingNote } from '../license-terms';
// the game player, loaded when a preview opens: most visits to a project never open one
const Stage = lazy(() => import('./Game').then((m) => ({ default: m.Stage })));

const metaField = (f: string) => ({
  genre: t('Genre', '类型'),
  tags: t('Tags from the platform list', '平台标签'),
  requirements: t('Compatibility requirements', '兼容性要求'),
  languages: t('Languages', '语言'),
  players: t('Players', '玩家'),
  content: t('Content descriptors (age rating)', '内容描述（年龄分级）'),
  listing_language: t('Base listing language', '默认文案语言'),
  tagline: t('Tagline (plain text)', '一句话简介（纯文本）'),
  description: t('Description (plain text)', '游戏详细介绍（纯文本）'),
  controls: t('Controls (plain text)', '操作说明（纯文本）'),
  cover: t('Designed 16:9 store cover', '设计好的 16:9 商店封面'),
  listing_translations: t('6-language store translations', '全平台 6 种语言商店文案'),
} as Record<string, string>)[f] ?? f;

function StoreMetadata({ m }: { m: { version: number; required: boolean; missing: string[]; age: number | null } }) {
  return (
    <section className="ap-panel">
      <header>
        <h3>{t('Store page metadata', '商店页面元数据')}</h3>
        <span className="hc-spacer" />
        <Badge tone={m.missing.length ? 'warn' : 'good'}>v{m.version}</Badge>
      </header>
      {m.age != null && <div className="hc-row"><AgeBadge age={m.age} /><b>{ageLabel(m.age)}</b></div>}
      {m.missing.length ? (
        <>
          <p>{m.required ? t('Publishing needs these first:', '发布前需要先填写：') : t('Not filled in yet:', '尚未填写：')}</p>
          <div className="ap-steps">
            {m.missing.map((f) => (
              <div key={f} className="todo"><i>!</i><span>{metaField(f)}</span></div>
            ))}
          </div>
          <p className="hc-small">{t('Ask your agent to run game_metadata. It walks through each one with the allowed values and what it detected in the code.', '让你的智能体执行 game_metadata。它会逐项说明可选的值以及从代码中检测到的内容。')}</p>
        </>
      ) : (
        <div className="ap-steps">
          <div className="done"><i><Icon kind="check" /></i><span>{t('Everything the store page needs is on record.', '商店页面所需的信息都已齐全。')}</span></div>
        </div>
      )}
    </section>
  );
}

/** Key Colour swatch picker: the Play storefront's Key Colour for this game, saved on the project. */
function KeyColorPanel({ id, slug, title, initial }: { id: string; slug: string; title: string; initial: string | null }) {
  const { toast } = useApp();
  const [picked, setPicked] = useState<string>(() => initial || '');
  const [busy, setBusy] = useState(false);
  const pick = async (hex: string) => {
    if (busy) return;
    const before = picked;
    setPicked(hex); setBusy(true);
    try {
      await api(`/console/projects/${id}`, { method: 'PATCH', body: { key_color: hex || null } });
      setChosenKeyColor(slug, hex || null); setChosenKeyColor(id, hex || null);
      setStoredProjectKeyColor(slug, null);
      toast(t('Game key colour updated.', '游戏主色已更新。'));
    } catch (e: any) { setPicked(before); toast(e.message, true); }
    finally { setBusy(false); }
  };
  const kc = keyColorFor(slug, picked || null);
  return (
    <section className="ap-panel ap-keycolor">
      <header>
        <h3>{t('Game key colour', '游戏主色')}</h3>
        <span className="hc-spacer" />
        {picked && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void pick('')}>{t('Reset', '恢复默认')}</Button>}
      </header>
      <p>{t('Used on the Play store stage, buttons, and category page.', '商店舞台、按钮和分类页会用这个颜色。')}</p>
      <div className="kc-preview" style={{ ['--key' as string]: kc.hex, ['--on-key' as string]: kc.onKey }} aria-hidden="true">
        <span className="kc-chip">{t('Preview', '预览')}</span>
        <b>{title}</b>
        <span className="kc-btn"><Icon kind="play" />{t('Play now', '立即游玩')}</span>
      </div>
      <div className="hc-row wrap" style={{ gap: 8 }}>
        {KEY_COLORS.map((swatch) => {
          const active = picked.toLowerCase() === swatch.hex.toLowerCase();
          return (
            <button
              key={swatch.hex}
              type="button"
              className="hc-chip"
              aria-pressed={active}
              disabled={busy}
              style={{ ['--key' as string]: swatch.hex, ['--on-key' as string]: swatch.onKey }}
              onClick={() => void pick(swatch.hex)}
            >
              <span className="hc-dot" style={{ background: swatch.hex }} />
              {swatch.name}
            </button>
          );
        })}
      </div>
    </section>
  );
}

const NEED_LABEL = {
  players: (have: number, need: number) => t('Players other than you: {have} of at least {need}', '除你之外的玩家：{have}（至少 {need}）', { have, need }),
  minutes: (have: number, need: number) => t('Average play time per player: {have} min of at least {need} min', '每位玩家平均游玩时长：{have} 分钟（至少 {need} 分钟）', { have, need }),
  quit: (have: number, need: number) => t('Players who left within a minute and never came back: {have}% (at most {need}%)', '一分钟内离开且再未回来的玩家：{have}%（至多 {need}%）', { have, need }),
  ratings: (have: number, need: number) => t('Ratings: {have} of at least {need}', '评分数：{have}（至少 {need}）', { have, need }),
  rating: (have: number, need: number) => t('Average rating: {have} (at least {need})', '平均评分：{have}（至少 {need}）', { have, need }),
};

/** The creator's request to move the game from the New shelf to the main store (src/shelf-requests.ts). */
function ShelfRequest({ id, st, live, onChange }: { id: string; st: any; live: boolean; onChange: () => void }) {
  const r = st.request, last = r?.last, [open, setOpen] = useState(false), [note, setNote] = useState('');
  const { busy, act } = useAct();
  if (!r) return null;
  const send = () => act('shelf', async () => { await api(`/console/projects/${id}/shelf-request`, { body: { note } }); setOpen(false); setNote(''); onChange(); }, t('Request sent. The platform will email you its decision.', '申请已提交，平台会通过邮件告知结果。'));
  const onNew = st.shelf === 'new';
  return (
    <>
      {last?.status === 'pending' && <Notice tone="info" title={t('Waiting for the platform', '等待平台处理')}>{t('You asked {when} for it to move to the main store. An admin will decide and you will get an email.', '你在{when}申请将它移入主商店。管理员处理后会通过邮件通知你。', { when: ago(last.created_at) })}</Notice>}
      {last?.status === 'declined' && onNew && <Notice tone="warn" title={t('Your request was declined', '你的申请未通过')}>{last.answer ? <span>{last.answer}</span> : null}{r.why === 'cooldown' && r.from ? <div>{t('You can ask again from {date}.', '{date} 起可以再次申请。', { date: dateTime(r.from) })}</div> : null}</Notice>}
      {last?.status === 'approved' && !onNew && <p className="hc-small">{t('Moved to the main store after your request.', '已根据你的申请移入主商店。')}{last.answer ? ` ${last.answer}` : ''}</p>}
      {live && onNew && r.can_ask && <div><Button size="sm" variant="secondary" onClick={() => setOpen(true)}>{t('Ask to move it to the main store', '申请移入主商店')}</Button></div>}
      {open && (
        <Modal title={t('Ask to move it to the main store', '申请移入主商店')} onClose={() => setOpen(false)} footer={<>
          <Button variant="ghost" onClick={() => setOpen(false)}>{t('Cancel', '取消')}</Button>
          <Button variant="primary" disabled={note.trim().length < 20 || busy === 'shelf'} onClick={() => void send()}>{t('Send request', '提交申请')}</Button>
        </>}>
          <div className="hc-col" style={{ gap: 12 }}>
            <p>{t('An admin reads your note and decides. If they agree, the game moves to the main store at once; if not, they tell you why and it stays on the New shelf, where it still moves by itself once players stick with it.', '管理员会阅读你的说明并做出决定。同意的话，游戏会立即进入主商店；不同意的话，会告诉你原因，游戏留在新品架上，玩家愿意持续游玩后仍会自动进入主商店。')}</p>
            <Textarea value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} rows={5} autoFocus placeholder={t('Why does it belong on the main store? (at least 20 characters)', '为什么它应该进入主商店？（至少 20 个字符）')} />
            <p className="hc-small hc-mute">{t('{n} of at least 20 characters', '已输入 {n} 个字符（至少 20 个）', { n: note.trim().length })}</p>
          </div>
        </Modal>
      )}
    </>
  );
}

function StoreStanding({ id, st, live, onChange }: { id: string; st: any; live: boolean; onChange: () => void }) {
  const left = st.graduation ? st.graduation.needs.filter((n: any) => !n.ok) : [];
  const cap = st.new_game_cap;
  return (
    <section className="ap-panel">
      <header><h3>{t('In the store', '在商店中')}</h3></header>
      {st.hidden && <Notice tone="bad">{st.hidden.reason === 'reports' ? t('Hidden from the store: enough players reported it. It stays playable by its link, and comes back by itself when you put a fixed version live.', '已在商店中隐藏：举报的玩家已达到阈值。它仍可通过链接游玩；你上线修复后的新版本后，它会自动回到商店。') : t('Hidden from the store by the platform.', '已被平台在商店中隐藏。')}</Notice>}
      {!st.new_shelf_on || st.shelf === 'main' ? <p>{live ? t('On the main store.', '在主商店中。') : t('Once live, it goes straight to the main store.', '上线后直接进入主商店。')}</p> : (
        <>
          <p>{live ? t('On the New shelf. It moves to the main store once players stick with it:', '在新品架上。玩家愿意持续游玩后，它会进入主商店：') : t('Once live, it starts on the New shelf and moves to the main store once players stick with it:', '上线后先进入新品架，玩家愿意持续游玩后进入主商店：')}</p>
          {st.graduation && (
            <div className="ap-steps">
              {st.graduation.needs.map((n: any) => (
                <div key={n.id} className={n.ok ? 'done' : 'todo'}>
                  <i>{n.ok ? <Icon kind="check" /> : '!'}</i>
                  <span>{NEED_LABEL[n.id as keyof typeof NEED_LABEL]?.(n.have, n.need) ?? n.id}</span>
                </div>
              ))}
            </div>
          )}
          {live && !left.length && <p className="hc-small">{t('It meets every condition and moves within 10 minutes.', '已满足所有条件，10 分钟内会移入主商店。')}</p>}
        </>
      )}
      <ShelfRequest id={id} st={st} live={live} onChange={onChange} />
      {st.reports_open > 0 && <p className="hc-small">{t('{n} open player reports.', '{n} 条待处理的玩家举报。', { n: st.reports_open })}</p>}
      {cap && cap.limited && <p className="hc-small">{t('New games you put live in the last 7 days: {used} of {cap}.', '过去 7 天你上线的新游戏：{used} / {cap}。', { used: cap.used, cap: cap.cap })}{cap.next_at ? ' ' + t('The next slot opens {when}.', '下一个名额将于 {when} 开放。', { when: dateTime(cap.next_at) }) : ''}</p>}
    </section>
  );
}

function VersionCompat({ c }: { c: GameCompat }) {
  const v = useCompat(c);
  return <div className="ver-compat"><CompatSection c={c} v={v} /></div>;
}

function Report({ v }: { v: any }) {
  const r = v.report;
  if (!r) return <p className="hc-mute">{v.status === 'verified' || v.status === 'failed' ? t('No report was stored for this version.', '该版本没有保存报告。') : t('Working on it. This page refreshes by itself.', '处理中，页面会自动刷新。')}</p>;
  return (
    <div className="hc-col" style={{ gap: 12 }}>
      <div>{(r.checks || []).map((c: any) => <CheckRow key={c.id} ok={c.ok} title={c.label} detail={c.detail} hint={!c.ok && c.hint} />)}</div>
      {r.playthrough === null && (r.checks || []).some((c: any) => c.id === 'input') && <p className="hc-small">{t('Only start-up, rendering and input were checked. This version has no play-through script (optional), so nothing played it through its own rules. Your agent can add one.', '仅检查了启动、渲染与输入。该版本没有试玩脚本（可选），因此没有按游戏自己的规则试玩。可以让你的智能体补上。')}</p>}
      {!!r.errors?.length && <pre className="ap-pre">{r.errors.join('\n')}</pre>}
      {!!r.missing?.length && <pre className="ap-pre">{t('Files that failed to load', '加载失败的文件')}:{'\n'}{r.missing.join('\n')}</pre>}
      {r.browser === 'unavailable' && <p className="hc-small">{t('The automatic browser check could not run for this version. Play the preview yourself for a short while to verify it.', '该版本无法进行自动浏览器检查。请亲自试玩预览版一小段时间来完成验证。')}</p>}
    </div>
  );
}

function BuildSkill({ id, p, skill, canMonetize, ready, reload }: { id: string; p: any; skill: any; canMonetize: boolean; ready: boolean; reload: () => Promise<unknown> }) {
  const { busy, act } = useAct(), [priceText, setPriceText] = useState<string | null>(null), s = useApp().config.settings;
  const cut = Number(s.platform_fee_percent), openCut = Number(s.platform_fee_open_percent ?? cut), skillCut = Number(s.skill_fee_percent ?? 5);
  const on = !!p.open_implementation, paidSkill = skill.price_cents > 0;
  const newestRow = skill.versions?.find((v: any) => v.version === skill.newest_version);
  const newestHas = !!newestRow;
  const newestMissing: string[] = newestRow ? (newestRow.missing_languages || []) : [];
  const perk = paidSkill
    ? t('A sold skill: this game keeps the standard {cut}% cut on its own sales, and the platform keeps {skill}% of each skill sale.', '付费技能：这款游戏自身销售按标准 {cut}% 收取，平台另从每笔技能销售中收取 {skill}%。', { cut, skill: skillCut })
    : p.price_cents > 0
      ? (s.paid_games_enabled && openCut < cut ? t('A free skill: while shared, the platform keeps {open}% of each sale of this game instead of {cut}%.', '免费技能：开放期间，平台从这款游戏的每笔销售中收取 {open}%，而不是 {cut}%。', { open: openCut, cut }) : null)
      : (Number(s.open_impl_free_boost_percent) > 0 ? t('While shared, this free game ranks higher among free games, unless players rate it poorly.', '开放期间，这款免费游戏在免费游戏中排名更靠前（玩家评价较差时除外）。') : null);
  const toggle = (next: boolean) => act('impl', async () => { await api(`/console/projects/${id}`, { method: 'PATCH', body: { open_implementation: next } }); await reload(); },
    next ? t('Shared. The build skill is now in the Creator Store.', '已开放。构建技能现已上架创作者商店。') : t('No longer shared.', '已停止分享。'));
  const savePrice = (cents: number) => act('sprice', async () => { await api(`/console/projects/${id}`, { method: 'PATCH', body: { skill_price_cents: cents } }); setPriceText(null); await reload(); },
    cents ? t('Skill price set to {price}.', '技能价格已设为 {price}。', { price: usd(cents) }) : t('The skill is now free.', '技能现在免费。'));
  const submitPrice = () => { const c = Math.round(Number(String(priceText).replace(',', '.')) * 100); if (!Number.isFinite(c) || c < 0) return; void savePrice(c); };
  const live = skill.live;

  return (
    <section className="ap-panel">
      <header>
        <h3>{t('Build skill', '构建技能')}</h3>
        <span className="hc-spacer" />
        {on ? <Badge tone="accent">{paidSkill ? usd(skill.price_cents) : t('Free', '免费')}</Badge> : <Badge>{t('Not shared', '未分享')}</Badge>}
      </header>
      <label className="hc-row" style={{ gap: 12 }}>
        <Switch checked={on} disabled={busy === 'impl'} onChange={(e) => void toggle(e.target.checked)} aria-label={t('Share this game\'s build skill', '分享这款游戏的构建技能')} />
        <Label help={t('When on, other developers can find this game in the Creator Store and copy its build skill: a written recipe their agents follow to make something similar. Your code is never shared.', '开启后，其他开发者可以在创作者商店找到这款游戏并复制它的构建技能：一份让他们的智能体照着做出类似作品的说明。你的代码永远不会被分享。')}>
          <b>{on ? t('In the Creator Store', '已上架创作者商店') : t('Not shared', '未分享')}</b>
        </Label>
      </label>
      <p>{t('Your agent writes this game\'s build skill: how it is made, as an agent skill other developers\' agents can follow to build something similar. No source code is ever shared. Your agent updates it before each release, so it always matches the live game.', '你的智能体会为这款游戏编写构建技能：以智能体技能的形式说明它是如何做出来的，其他开发者的智能体可以按此做出类似的游戏。源代码永远不会被分享。智能体会在每次发布前更新它，使其始终与线上游戏一致。')}</p>
      {perk && <p className="hc-small" style={on ? { color: 'var(--good)' } : undefined}>{perk}</p>}
      <KeyValue items={[
        [t('Live skill', '线上技能'), !live ? <span className="hc-mute">{t('Not written yet', '尚未编写')}</span> : live.written_by_platform ? <span style={{ color: 'var(--warn)' }}>{t('Not written by your agent yet', '你的智能体尚未编写')}</span> : <span>v{live.version} · {live.in_sync ? t('matches the live game', '与线上游戏一致') : t('behind the live game', '落后于线上游戏')}{live.languages?.length ? ` (${live.languages.join(', ')})` : ''}</span>],
        skill.newest_version && [t('Newest version', '最新版本'), <span>v{skill.newest_version} · {!newestHas ? t('no skill yet', '尚无技能') : newestMissing.length ? t('missing languages: {langs}', '缺少语言：{langs}', { langs: newestMissing.join(', ') }) : t('skill written', '技能已编写')}</span>],
        on && [t('Copies', '复制次数'), num(skill.copies)],
        on && paidSkill && [t('Skill sales', '技能销量'), `${num(skill.sales?.n || 0)} · ${usd(skill.sales?.net || 0)}`],
      ]} />
      {on && skill.required_to_publish && skill.newest_version && (!newestHas || newestMissing.length > 0) && skill.newest_version !== p.live_version && (
        <Notice tone="info">
          {!newestHas
            ? t('Before version {n} can go live, ask your agent to update the build skill for it (build_skill). Publishing waits for it while the skill is shared.', '第 {n} 版上线前，请让你的智能体为它更新构建技能（build_skill）。技能分享期间，发布会等待技能就绪。', { n: skill.newest_version })
            : t('Before version {n} can go live, ask your agent to finish the missing build skill languages ({langs}) via build_skill.', '第 {n} 版上线前，请让你的智能体通过 build_skill 补齐构建技能缺失的语言（{langs}）。', { n: skill.newest_version, langs: newestMissing.join(', ') })}
        </Notice>
      )}
      <div className="hc-col" style={{ gap: 10 }}>
        <Label help={t('What another developer pays to copy the build skill. Leave it free and anyone can read it in full; set a price and they buy it first.', '其他开发者复制构建技能需支付的价格。设为免费则任何人都能完整阅读；设定价格后需先购买。')}><b className="hc-small">{t('Skill price', '技能价格')}</b></Label>
        {priceText === null ? (
          <div className="hc-row wrap">
            <b>{paidSkill ? usd(skill.price_cents) : t('Free', '免费')}</b>
            <span className="hc-spacer" />
            {canMonetize && ready && s.paid_skills_enabled !== false && <Button size="sm" onClick={() => setPriceText(paidSkill ? (skill.price_cents / 100).toFixed(2) : '')}>{t('Change', '修改')}</Button>}
            {paidSkill && <Button size="sm" variant="ghost" onClick={() => void savePrice(0)} disabled={busy === 'sprice'}>{t('Make free', '改为免费')}</Button>}
          </div>
        ) : (
          <div className="hc-row wrap">
            <span className="hc-mute">$</span>
            <Input style={{ width: 120 }} mono inputMode="decimal" value={priceText} placeholder="0.00" onChange={(e) => setPriceText(e.target.value)} autoFocus aria-label={t('Skill price in US dollars', '技能价格（美元）')} />
            <Button size="sm" variant="primary" onClick={submitPrice} disabled={busy === 'sprice'}>{t('Save', '保存')}</Button>
            <Button size="sm" variant="ghost" onClick={() => setPriceText(null)}>{t('Cancel', '取消')}</Button>
          </div>
        )}
        {!canMonetize && s.paid_skills_enabled !== false && (
          <p className="hc-small">
            {t('Selling build skills requires a creator license.', '出售构建技能需要创作者许可。')}{' '}
            <Link className="hc-link" to="/license">{t('Get a creator license', '获取创作者许可')}</Link>
          </p>
        )}
        {canMonetize && !ready && !paidSkill && s.paid_skills_enabled !== false && (
          <p className="hc-small">
            {t('To sell it, set up your selling account first.', '如需出售，请先开通收款商户账户。')}{' '}
            <Link className="hc-link" to="/console/earnings">{t('Set up my selling account', '开通我的收款商户账户')}</Link>
          </p>
        )}
        {skill.split ? <KeyValue items={[[t('Platform fee', '平台抽成'), usd(skill.split.cut ?? skill.split.fee)], [t('You receive per skill sale, before the card fee', '每笔技能销售你获得（未扣支付手续费）'), usd(skill.split.net), 'good']]} />
          : <p className="hc-small">{s.paid_skills_enabled !== false ? t('Free skills show in full to everyone. To sell it, set a price from {min} to {max}; the platform keeps {skill}% of each skill sale, apart from game sales.', '免费技能对所有人完整展示。如需出售，可定价 {min} 至 {max}；平台从每笔技能销售中收取 {skill}%，与游戏销售分开计算。', { min: usd(s.skill_price_min_cents), max: usd(s.skill_price_max_cents), skill: skillCut }) : t('Selling skills is turned off on this platform.', '平台暂未开放技能销售。')}</p>}
      </div>
      <div className="hc-row wrap">
        {on && p.status === 'live' && <Button size="sm" variant="primary" to={`/creator-store/${p.slug}`}>{t('Open in the Creator Store', '在创作者商店中查看')}</Button>}
        {!p.live_version && <span className="hc-small">{t('Publish the game first. The skill describes the live version.', '请先发布游戏，技能描述的是线上版本。')}</span>}
      </div>
    </section>
  );
}

function FreeTrial({ id, paid, trial, max, reload }: { id: string; paid: boolean; trial: { minutes: number; active: boolean; players: number; bought: number }; max: number; reload: () => Promise<unknown> }) {
  const { busy, act } = useAct(), [mins, setMins] = useState<string | null>(null);
  const on = paid && trial.minutes > 0;
  const save = (m: number) => act('trial', async () => {
    if (!Number.isInteger(m) || m < 0 || m > max) throw new Error(t('Enter a whole number of minutes from 1 to {max}.', '请输入 1 到 {max} 之间的整数分钟。', { max }));
    await api(`/console/projects/${id}`, { method: 'PATCH', body: { trial_minutes: m } }); setMins(null); await reload();
  }, m ? t('Free trial set to {m} minutes.', '免费试玩已设为 {m} 分钟。', { m }) : t('Free trial turned off.', '已关闭免费试玩。'));
  const toggle = (next: boolean) => { if (next) setMins(String(trial.minutes || Math.min(30, max))); else if (trial.minutes) void save(0); else setMins(null); };
  return (
    <section className="ap-panel">
      <header>
        <h3><Label help={t('Lets players play a paid game for a few minutes before they buy. When the time runs out, they have to buy it to keep playing.', '让玩家在购买付费游戏前先免费玩几分钟。时间用完后，需要购买才能继续玩。')}>{t('Free trial', '免费试玩')}</Label></h3>
        <span className="hc-spacer" />
        <Switch checked={on || mins !== null} disabled={!paid || busy === 'trial'} onChange={(e) => toggle(e.target.checked)} aria-label={t('Let players try it for free', '允许玩家免费试玩')} />
      </header>
      <p>{!paid ? t('Set a price first. A free game needs no trial.', '请先设置价格。免费游戏无需试玩。') : on ? <b>{trial.minutes === 1 ? t('1 minute before buying', '购买前可玩 1 分钟') : t('{minutes} minutes before buying', '购买前可玩 {minutes} 分钟', { minutes: trial.minutes })}</b> : t('Players must buy before playing.', '玩家需购买后才能游玩。')}</p>
      {mins !== null && (
        <div className="hc-row wrap">
          <Input style={{ width: 92 }} mono inputMode="numeric" value={mins} onChange={(e) => setMins(e.target.value.replace(/[^0-9]/g, ''))} autoFocus aria-label={t('Trial length in minutes', '试玩时长（分钟）')} />
          <span className="hc-mute">{t('minutes', '分钟')}</span>
          <Button size="sm" variant="primary" onClick={() => void save(Number(mins))} disabled={busy === 'trial' || !mins}>{t('Save', '保存')}</Button>
          <Button size="sm" variant="ghost" onClick={() => setMins(null)}>{t('Cancel', '取消')}</Button>
        </div>
      )}
      {on && mins === null && (
        <div className="hc-row wrap" style={{ justifyContent: 'space-between' }}>
          <span className="hc-small">{t('{players} tried it · {bought} then bought it', '{players} 人试玩 · 其中 {bought} 人购买', { players: num(trial.players), bought: num(trial.bought) })}</span>
          <Button size="sm" onClick={() => setMins(String(trial.minutes))}>{t('Change', '修改')}</Button>
        </div>
      )}
      <p className="hc-small">{t('Players who have not bought the game can play this long in total, then are asked to buy. The time is counted on our servers for their account, so reloading or switching devices does not reset it. Up to {max} minutes.', '未购买的玩家总共可以玩这么久，之后会提示购买。时长按玩家账号在服务器端计算，刷新页面或更换设备都不会重置。最长 {max} 分钟。', { max })}</p>
    </section>
  );
}

type SaleView = {
  enabled: boolean; running: { price_cents: number; regular_cents: number; percent_off: number; starts_at: number; ends_at: number } | null;
  last: { price_cents: number; starts_at: number; ended_at: number } | null; next_sale_at: number | null;
  rules: { max_days: number; min_percent_off: number; min_price_cents: number; gap_days: number }; split: { fee: number; net: number } | null;
};

function SaleCard({ id, regular, sale, canMonetize = true, reload }: { id: string; regular: number; sale: SaleView; canMonetize?: boolean; reload: () => Promise<unknown> }) {
  const { busy, act } = useAct(), [form, setForm] = useState<{ price: string; days: string } | null>(null);
  const r = sale.rules, run = sale.running, most = Math.floor((regular * (100 - r.min_percent_off)) / 100);
  const daysSoFar = run ? Math.ceil((Date.now() - run.starts_at) / 86_400_000) : 0;
  const open = () => setForm(run ? { price: (run.price_cents / 100).toFixed(2), days: String(Math.round((run.ends_at - run.starts_at) / 86_400_000)) } : { price: (Math.max(r.min_price_cents, Math.round(regular * 0.75)) / 100).toFixed(2), days: String(Math.min(7, r.max_days)) });
  const save = () => act('sale', async () => {
    const cents = Math.round(parseFloat(form?.price || '') * 100), days = Number(form?.days);
    if (!Number.isFinite(cents) || cents <= 0) throw new Error(t('Enter a sale price like 2.99.', '请输入类似 2.99 的特价。'));
    if (!Number.isInteger(days) || days < 1 || days > r.max_days) throw new Error(t('Enter a whole number of days from 1 to {max}.', '请输入 1 到 {max} 之间的整数天数。', { max: r.max_days }));
    await api(`/console/projects/${id}`, { method: 'PATCH', body: { sale: { price_cents: cents, days } } }); setForm(null); await reload();
  }, run ? t('Sale updated.', '特价已更新。') : t('Sale started. The store shows it now.', '特价已开始，商店已同步显示。'));
  const end = async () => { if (await ask({ title: t('End the sale now?', '现在结束特价吗？'), body: t('The game goes back to {price} at once.', '游戏将立即恢复为 {price}。', { price: usd(regular) }), confirm: t('End sale', '结束特价'), danger: true })) void act('sale', async () => { await api(`/console/projects/${id}`, { method: 'PATCH', body: { sale: null } }); await reload(); }, t('Sale ended.', '特价已结束。')); };
  const waiting = !run && sale.next_sale_at && sale.next_sale_at > Date.now() ? sale.next_sale_at : null;

  return (
    <section className="ap-panel">
      <header>
        <h3><Label help={t('A lower price for a set number of days. Players who wishlisted the game are told, and the regular price comes back by itself when the sale ends.', '在设定的天数内以更低价格出售。加入愿望单的玩家会收到通知，特价结束后自动恢复原价。')}>{t('Limited-time sale', '限时特价')}</Label></h3>
        <span className="hc-spacer" />
        {run && <Badge tone="good">{t('Running', '进行中')}</Badge>}
      </header>
      {!sale.enabled ? <p>{t('Sales are turned off on this platform.', '平台暂未开放特价。')}</p>
        : !(regular > 0) ? <p>{t('Set a price first. A free game cannot go on sale.', '请先设置价格。免费游戏无法设置特价。')}</p>
        : (
          <>
            {run && form === null && (
              <>
                <div className="hc-row">
                  <b style={{ fontSize: 28, fontVariantNumeric: 'tabular-nums' }}>{usd(run.price_cents)}</b>
                  <Badge tone="accent">−{run.percent_off}%</Badge>
                  <s className="hc-mute">{usd(run.regular_cents)}</s>
                </div>
                <KeyValue items={[[t('Ends', '结束时间'), dateTime(run.ends_at)], ...(sale.split ? [[t('You receive per sale, before the card fee', '每笔销售你获得（未扣支付手续费）'), usd(sale.split.net), 'good'] as [string, string, string]] : [])]} />
                <div className="hc-row"><Button size="sm" onClick={open} disabled={!canMonetize}>{t('Change', '修改')}</Button><Button size="sm" variant="danger" onClick={end} disabled={busy === 'sale'}>{t('End sale', '结束特价')}</Button></div>
              </>
            )}
            {!run && form === null && (
              <div className="hc-row wrap" style={{ justifyContent: 'space-between' }}>
                <span>{waiting ? t('The next sale can start {date}.', '下一次特价可于 {date} 开始。', { date: dateTime(waiting) }) : t('Not on sale.', '目前没有特价。')}</span>
                <Button size="sm" variant="primary" onClick={open} disabled={!canMonetize || !!waiting}>{t('Start a sale', '开始特价')}</Button>
              </div>
            )}
            {form !== null && (
              <div className="hc-col" style={{ gap: 12 }}>
                <div className="hc-row wrap">
                  <span className="hc-mute">$</span>
                  <Input style={{ width: 110 }} mono inputMode="decimal" value={form.price} onChange={(e) => setForm({ ...form, price: e.target.value })} autoFocus aria-label={t('Sale price in US dollars', '特价（美元）')} />
                  <Help label={t('About the sale price', '关于特价')} text={t('What buyers pay during the sale, in US dollars. It has to be clearly below the regular price.', '特价期间买家支付的价格（美元），必须明显低于原价。')} />
                  <Input style={{ width: 78 }} mono inputMode="numeric" value={form.days} onChange={(e) => setForm({ ...form, days: e.target.value.replace(/[^0-9]/g, '') })} aria-label={t('Sale length in days', '特价天数')} />
                  <span className="hc-mute">{run ? t('days in total', '天（总计）') : t('days', '天')}</span>
                </div>
                <div className="hc-row"><Button size="sm" variant="primary" onClick={save} disabled={busy === 'sale'}>{run ? t('Save', '保存') : t('Start sale', '开始特价')}</Button><Button size="sm" variant="ghost" onClick={() => setForm(null)}>{t('Cancel', '取消')}</Button></div>
                {run && <p className="hc-small">{t('Counted from when the sale started, {days} days ago.', '从特价开始时计算，已进行 {days} 天。', { days: daysSoFar })}</p>}
              </div>
            )}
            <p className="hc-small">{t('Buyers pay the sale price until it ends; the store shows it with your regular price struck through and when it ends. A sale takes at least {pct}% off ({most} or less), lasts up to {max} days, and your regular price stays fixed while it runs.', '特价结束前，买家按特价付款；商店会显示特价、划掉的原价以及结束时间。特价至少优惠 {pct}%（{most} 或更低），最长 {max} 天，期间原价不可修改。', { pct: r.min_percent_off, most: usd(most), max: r.max_days })}{r.gap_days > 0 ? ' ' + t('The next sale can start {gap} days after one ends or after the regular price goes up.', '特价结束或原价上调后，需等待 {gap} 天才能开始下一次特价。', { gap: r.gap_days }) : ''}</p>
          </>
        )}
    </section>
  );
}

const SELLING_NOTE = () => t('What the game costs and how it is sold: price, sales, discount codes, bundles, the free trial, its build skill in the Creator Store, and other storefronts.', '游戏的价格和销售方式：价格、特价、折扣码、捆绑包、免费试玩、在创作者商店出售的制作技能，以及其他平台。');
const COMMUNITY_NOTE = () => t('Reaching and gathering players: news posts, the coming soon page, playtests and what players can add to the game.', '吸引和聚集玩家：新闻动态、即将推出页面、试玩测试，以及玩家可以为游戏添加的内容。');
const VERSIONS_ASIDE = () => t('Your agent deploys, verifies and publishes', '由智能体部署、验证并发布');

const SkVersion = ({ open }: { open?: boolean }) => (
  <div className={'ver' + (open ? ' open' : '')}>
    <button type="button" disabled tabIndex={-1}><span className="chev" aria-hidden="true" /><b className="hc-code"><SkT w={22} /></b><Sk kind="tag" className="sk-badge" /><span className="hc-mute clip" style={{ flex: 1 }}><SkT w="40%" /></span><span className="hc-small"><SkT w={70} /></span></button>
    {open && (
      <div className="body">
        <div className="hc-col" style={{ gap: 12 }}>
          <div>
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="check">
                <Sk kind="dot" w={24} h={24} />
                <div style={{ flex: 1 }}><b style={{ display: 'block' }}><SkT w={`${46 + i * 11}%`} /></b><div className="mute fs-sm"><SkT w={`${64 + (i * 9) % 24}%`} /></div></div>
              </div>
            ))}
          </div>
        </div>
        <div className="hc-col" style={{ gap: 12 }}>
          <Sk kind="box" className="sk-clip" />
          <KeyValue items={[
            [t('Files', '文件'), <SkT key="f" w={92} />],
            [t('Load time', '加载耗时'), <SkT key="l" w={56} />],
            [t('Frame rate in check', '检查帧率'), <SkT key="r" w={52} />],
            [t('Created', '创建于'), <SkT key="c" w={118} />],
          ]} />
        </div>
      </div>
    )}
  </div>
);

const SkActivityRows = ({ n = 3 }: { n?: number }) => (
  <div className="ap-list">
    {Array.from({ length: n }, (_, i) => (
      <div key={i}>
        <span className="ap-act-item">
          <Sk kind="tag" className="sk-badge" w={68} />
          <small><SkLines lines={2} w="90%" last="55%" /></small>
        </span>
        <span className="r hc-small"><SkT w={44} /></span>
      </div>
    ))}
  </div>
);

export const ProjectSkeleton = ({ id: _id, section = 'overview', member }: { id: string; section?: 'overview' | 'selling' | 'community'; member?: boolean }) => (
  <Skeleton className="ap-flow">
    <div className="ap-head">
      <ProjectIdentity
        title={<SkT w={260} />}
        badge={<><Sk kind="tag" className="sk-badge" />{member && section === 'overview' && <Sk kind="tag" className="sk-badge" w={52} />}</>}
        subtitle={<SkT w={220} />}
        compact={section !== 'overview'}
      />
      <div className="acts">{member ? <SkBtn w={138} /> : <><SkBtn w={138} /><SkBtn w={172} /><SkBtn w={186} /><SkBtn w={118} /></>}</div>
    </div>
    {section === 'selling' ? (
      <div className="hc-col" style={{ gap: 24 }}>
        <p className="hc-mute">{SELLING_NOTE()}</p>
        <div className="ap-split even">
          {/* the same cards as the loaded tab, in the same columns */}
          <div className="hc-col" style={{ gap: 20 }}>
            <section className="ap-panel">
              <header>
                <h3><span className="help-label">{t('Price', '价格')}<span className="help-q" aria-hidden="true">?</span></span></h3>
                <span className="hc-spacer" />
                <SkBtn size="sm" w={76} />
              </header>
              <b style={{ fontSize: 32 }}><SkT w={62} /></b>
              <SkText lines={2} className="hc-small" />
            </section>
            <section className="ap-panel">
              <header>
                <h3><span className="help-label">{t('Limited-time sale', '限时特价')}<span className="help-q" aria-hidden="true">?</span></span></h3>
              </header>
              <div className="hc-row wrap" style={{ justifyContent: 'space-between' }}>
                <span><SkT w={120} /></span>
                <SkBtn size="sm" w={110} />
              </div>
              <SkText lines={3} className="hc-small" />
            </section>
            <section className="ap-panel">
              <header>
                <h3><span className="help-label">{t('Free trial', '免费试玩')}<span className="help-q" aria-hidden="true">?</span></span></h3>
                <span className="hc-spacer" />
                <Switch disabled />
              </header>
              <p><SkT w={180} /></p>
              <SkText lines={3} className="hc-small" />
            </section>
          </div>
          <div className="hc-col" style={{ gap: 20 }}>
            <CouponsCardSkeleton bare />
            {!member && <BundlesCardSkeleton bare />}
            {!member && (
              <section className="ap-panel">
                <header>
                  <h3>{t('Build skill', '构建技能')}</h3>
                  <span className="hc-spacer" />
                  <Sk kind="tag" className="sk-badge" w={72} />
                </header>
                <div className="hc-row" style={{ gap: 12 }}>
                  <Switch disabled />
                  <b><SkT w={120} /></b>
                </div>
                <p>{t('Your agent writes this game\'s build skill: how it is made, as an agent skill other developers\' agents can follow to build something similar. No source code is ever shared. Your agent updates it before each release, so it always matches the live game.', '你的智能体会为这款游戏编写构建技能：以智能体技能的形式说明它是如何做出来的，其他开发者的智能体可以按此做出类似的游戏。源代码永远不会被分享。智能体会在每次发布前更新它，使其始终与线上游戏一致。')}</p>
                <KeyValue items={[
                  [t('Live skill', '线上技能'), <SkT key="l" w={132} />],
                  [t('Newest version', '最新版本'), <SkT key="n" w={118} />],
                ]} />
                <div className="hc-col" style={{ gap: 10 }}>
                  <b className="hc-small">{t('Skill price', '技能价格')}</b>
                  <div className="hc-row wrap">
                    <b><SkT w={52} /></b>
                    <span className="hc-spacer" />
                    <SkBtn size="sm" w={76} />
                  </div>
                  <SkText lines={2} className="hc-small" />
                </div>
              </section>
            )}
            {!member && <PublishElsewhereCardSkeleton />}
          </div>
        </div>
      </div>
    ) : section === 'community' ? (
      <div className="hc-col" style={{ gap: 24 }}>
        <p className="hc-mute">{COMMUNITY_NOTE()}</p>
        <div className="ap-split even">
          <div className="hc-col" style={{ gap: 20 }}>
            <DevlogCardSkeleton />
          </div>
          <div className="hc-col" style={{ gap: 20 }}>
            <ComingSoonCardSkeleton bare />
            <PlaytestCardSkeleton bare />
            <PlayerFeaturesCardSkeleton />
          </div>
        </div>
      </div>
    ) : member ? (
      <div className="ap-flow">
        <section className="ap-panel">
          <header><h3>{t('Your access', '你的权限')}</h3><span className="hc-spacer" /><SkBtn size="sm" w={68} /></header>
          <p><SkT w="64%" /></p>
          <p className="hc-mute"><SkT w="52%" /></p>
          <p className="hc-small hc-mute">{t('Sales income goes to the project\'s owner; the platform does not pay members. You can leave the project at any time on the Team page.', '销售收入归项目所有者，平台不向成员付款。你可以随时在「团队」页退出项目。')}</p>
        </section>
        <div className="ap-stats">
          <Stat label={t('Plays, 30 days', '近 30 天游玩')} value={<SkT w={48} />} sub={<SkT w={104} />} />
          <Stat label={t('Playing now', '正在游玩')} value={<SkT w={32} />} />
          <Stat label={t('Game sales', '游戏销量')} value={<SkT w={48} />} sub={<SkT w={104} />} />
        </div>
        <section className="ap-sec">
          <header><h2>{t('Versions', '版本')}</h2></header>
          <SkTable dense className="hc-table-cards" rows={3} head={[t('Version', '版本'), t('Status', '状态'), t('Note', '说明'), t('Created', '创建时间')]} num={[3]} />
        </section>
      </div>
    ) : (
      <div className="ap-flow">
        <div className="ap-stats cols-3">
          {[t('Online now', '当前在线'), t('Plays', '游玩次数'), t('Time played', '游玩时长'), t('Rating', '评分'), t('Game sales', '游戏销量'), t('Skill sales', '技能销量')].map((l, i) => (
            <Stat key={i} label={l} value={<SkT w={48} />} sub={<SkT w={80} />} />
          ))}
        </div>
        <div className="ap-split side">
          <div className="hc-col" style={{ gap: 16 }}>
            <section className="ap-panel" style={{ padding: 0, overflow: 'hidden', gap: 0 }}>
              <header style={{ padding: '22px 24px 16px' }}>
                <h3>{t('Versions', '版本')}</h3>
                <span className="hc-spacer" />
                <span className="hc-small">{VERSIONS_ASIDE()}</span>
              </header>
              <div><SkVersion open /><SkVersion /></div>
            </section>
            <section className="ap-panel">
              <header><h3>{t('Last 30 days', '近 30 天')}</h3></header>
              <div className="hc-col" style={{ gap: 20 }}>
                <ChartBlock label={t('Plays per day', '每日游玩次数')} value={<SkT w={50} />}><SkBars /></ChartBlock>
                <ChartBlock label={t('Minutes played per day', '每日游玩分钟数')} value={<SkT w={50} />}><SkBars /></ChartBlock>
              </div>
            </section>
            <FeedbackQueueSkeleton bare />
            <div className="hc-fold surface">
              <div className="hc-fold-head" style={{ cursor: 'default' }}>
                <span className="hc-fold-t">{t('Look', '外观')}</span>
                <span className="hc-fold-s">{t('Cover and theme colour', '封面和主题色')}</span>
                <span className="hc-fold-chev" aria-hidden="true" />
              </div>
            </div>
          </div>
          <aside className="hc-col" style={{ gap: 16 }}>
            <section className="ap-panel"><header><h3>{t('In the store', '在商店中')}</h3></header><SkText lines={2} /></section>
            <section className="ap-panel">
              <header>
                <h3>{t('Store page metadata', '商店页面元数据')}</h3>
                <span className="hc-spacer" />
                <Sk kind="tag" className="sk-badge" w={36} />
              </header>
              <div className="ap-steps">
                <div><Sk kind="dot" w={26} h={26} /><span><SkT w={180} /></span></div>
              </div>
            </section>
            <section className="ap-panel"><header><h3>{t('Upload build', '上传构建')}</h3></header><UploadBuildCardSkeleton /></section>
            <div className="hc-fold surface">
              <div className="hc-fold-head" style={{ cursor: 'default' }}>
                <span className="hc-fold-t">{t('Project settings', '项目设置')}</span>
                <span className="hc-fold-chev" aria-hidden="true" />
              </div>
            </div>
            <section className="ap-panel"><header><h3>{t('Activity', '动态')}</h3></header><SkActivityRows n={3} /></section>
          </aside>
        </div>
      </div>
    )}
  </Skeleton>
);

export function Project({ id, section = 'overview' }: { id: string; section?: 'overview' | 'selling' | 'community' }) {
  const { config, user } = useApp(), { busy, act } = useAct(), s = config.settings;
  const { data, error, loading, reload } = useData<any>(`/console/projects/${id}`);
  const [pvOpen, setPvOpen] = useState<{ error?: string } | null>(null);
  const [open, setOpen] = useState<number | null>(null), [preview, setPreview] = useState<string | null>(null), [previewSession, setPreviewSession] = useState<string | null>(null), [previewClock, setPreviewClock] = useState<string | null>(null), [previewOrient, setPreviewOrient] = useState<Orientation>('any'), [priceText, setPriceText] = useState<string | null>(null);
  usePlayClock(preview ? previewSession : null, preview ? previewClock : null);
  const stage = useRef<StageCtl>(null), stageBox = useRef<HTMLDivElement>(null), [shot, setShot] = useState<Shot | null>(null), [fbStamp, setFbStamp] = useState(0), [canCapture, setCanCapture] = useState(false);
  const screen = usePreviewScreen(!!preview, previewOrient, stageBox);

  const working = !!data?.versions?.some((v: any) => ['queued', 'deploying', 'verifying'].includes(v.status));
  useEffect(() => { if (!working) return; const i = setInterval(() => { if (document.visibilityState === 'visible') void reload(); }, 4000); return () => clearInterval(i); }, [working, reload]);
  useEffect(() => {
    const first = versionNumber(data?.versions?.[0]);
    if (data && open === null && first !== null) setOpen(first);
  }, [data]); // eslint-disable-line react-hooks/exhaustive-deps

  if (error && !data) return <div className="ap-page"><Fail error={error} retry={reload} /></div>;
  if (loading && !data) return <ProjectSkeleton id={id} section={section} />;
  // a team member: the overview is their own page; the store and pricing pages show what their access opens, without
  // edit controls at read only (the server refuses anything else anyway; src/collab-core.ts NEEDS)
  if (data.member_view && section === 'overview') return <MemberOverview id={id} data={data} />;
  const acc: AccessView | null = data.member_view ? data.access : null;
  const canDo = (a: string) => !acc || !!acc.can[a];
  if (acc && !canDo(section === 'selling' ? 'pricing_read' : 'store_read')) {
    return <div className="ap-page"><EmptyState icon="lock" title={t('No access to this area', '没有这个功能区的权限')}>{t('Ask the owner or an admin of the project for access.', '请向项目所有者或管理员申请权限。')}</EmptyState></div>;
  }
  const readOnly = !!acc && !canDo(section === 'selling' ? 'pricing' : 'edit_listing');
  const p = data.project, versions = (data.versions || []) as any[], reg: number = p.regular_price_cents ?? p.price_cents;
  const ownerLicensed = data.owner_licensed ?? (!acc ? !!user?.creator : true);
  const activeJam = data.active_jam as { slug: string; title: string; voting_ends_at: number } | null | undefined;
  const licRequired = s.creator_fee_required !== false;
  const canMonetize = !licRequired || ownerLicensed;
  // buyers pay on the owner's own selling account: until it takes payments, nothing can get a price
  const ownerReady = data.owner_ready ?? (!acc ? !!user?.seller_ready : true);
  const priced = reg > 0 || p.skill_price_cents > 0 || data.skill?.price_cents > 0;

  // the preview window opens at once on the game's start screen; the game loads into it when the platform answers,
  // and a failure is said inside it
  const playPreview = async () => {
    setPvOpen({}); setShot(null);
    try {
      const r = await api<{ url: string; isolated?: boolean; session: string; clock?: string; orientation?: Orientation }>(`/console/projects/${id}/preview`, { method: 'POST' });
      if (needsIsolation(r.isolated)) return;
      const orient = r.orientation ?? 'any';
      setPreviewSession(r.session); setPreviewClock(r.clock || null); setPreviewOrient(orient);
      screen.reset(orient);
      setPreview(withPlayLang(r.url));
    } catch (e) { setPvOpen({ error: (e as Error).message || t('The preview could not start. Try again.', '预览无法启动，请重试。') }); }
  };
  const closePreview = () => { setPreview(null); setPvOpen(null); setShot(null); void reload(); };
  const offline = async () => { if (await ask({ title: t('Take this game offline?', '下线这款游戏吗？'), body: t('It leaves the store and is no longer sold until you put it back. Players who bought it keep playing it.', '在重新上线之前，它会从商店下架并停止出售。已购买的玩家仍可继续游玩。'), confirm: t('Take offline', '下线'), danger: true })) void act('off', async () => { await api(`/console/projects/${id}/offline`, { method: 'POST' }); await reload(); }, t('The game is offline.', '游戏已下线。')); };
  const remove = async () => {
    const ok = await ask({
      title: t('Delete "{title}"?', '删除“{title}”吗？', { title: p.title }),
      body: t('It stops counting toward your project limit and its preview stops working. Players\' saves are deleted after 30 days.', '它将不再计入你的项目上限，预览也会停止。玩家存档会在 30 天后删除。'),
      confirm: t('Delete project', '删除项目'), danger: true, typed: p.slug,
      typedLabel: t('Type its address ({slug}) to confirm', '请输入它的地址（{slug}）确认', { slug: p.slug }),
    });
    if (!ok) return;
    void act('del', async () => { await api(`/console/projects/${id}/delete`, { method: 'POST', body: { confirm: p.slug } }); window.dispatchEvent(new Event('hc:projects-changed')); navigate('/console', true); }, t('Project deleted.', '项目已删除。'));
  };
  const online = () => act('on', async () => { await api(`/console/projects/${id}/online`, { method: 'POST' }); await reload(); }, t('Going back online. This takes a moment.', '正在重新上线，请稍候。'));
  const savePrice = () => act('price', async () => {
    const cents = Math.round(parseFloat(priceText || '0') * 100);
    if (!Number.isFinite(cents) || cents < 0) throw new Error(t('Enter a price like 4.99, or 0 for free.', '请输入类似 4.99 的价格，免费请填 0。'));
    await api(`/console/projects/${id}`, { method: 'PATCH', body: { price_cents: cents } }); setPriceText(null); await reload();
  }, t('Price saved.', '价格已保存。'));
  const saveFree = () => act('price', async () => {
    await api(`/console/projects/${id}`, { method: 'PATCH', body: { price_cents: 0 } }); setPriceText(null); await reload();
  }, t('The game is now free.', '游戏现已改为免费。'));
  const daily: any[] = data.daily || [];
  const plays = series<any>(daily, 30, (r) => r.plays), mins = series<any>(daily, 30, (r) => Math.round(r.seconds / 60));
  const sum30 = (k: string) => daily.reduce((a: number, r: any) => a + r[k], 0);

  return (
    <div className="ap-flow">
      <div className="ap-head">
        <ProjectIdentity
          project={p}
          compact={section !== 'overview'}
          badge={<><StatusBadge status={p.status} />{readOnly && <Badge>{t('Read only', '只读')}</Badge>}</>}
          subtitle={`${p.live_version ? `v${p.live_version}` : t('not published', '未发布')}${p.tagline ? ` · ${p.tagline}` : ''}`}
        />
        <div className="acts">
          {p.status === 'live' && <Button to={`/g/${p.slug}`}><Icon kind="eye" />{t('Store page', '商店页面')}</Button>}
          {p.preview_version && canDo('dev_read') && <Button onClick={() => void playPreview()} disabled={!!pvOpen && !preview && !pvOpen.error}><Icon kind="play" />{t('Play preview', '试玩预览')} v{p.preview_version}</Button>}
          {!acc && <Button to="/console/workbench" variant="primary"><Icon kind="wand" />{t('Open Workbench', '打开工作台')}</Button>}
          {p.status === 'live' && canDo('publish') && <Button variant="danger" onClick={offline} disabled={busy === 'off'}>{t('Take offline', '下线')}</Button>}
          {p.status === 'offline' && p.live_version && canDo('publish') && <Button variant="primary" onClick={online} disabled={busy === 'on'}>{t('Put back online', '重新上线')}</Button>}
        </div>
      </div>

      {p.status === 'removed' && <Notice tone="bad">{t('This game was removed by the platform.', '该游戏已被平台移除。')} {p.removed_reason}</Notice>}

      {section === 'selling' ? (
        <div className="hc-col" style={{ gap: 24 }}>
          <p className="hc-mute">{SELLING_NOTE()}</p>
          {!canMonetize && (
            <Notice tone="info" actions={!acc ? <Button size="sm" variant="primary" to="/license">{t('Get a creator license', '获取创作者许可')}</Button> : undefined}>
              {!acc
                ? t('Free games publish with no creator license. Get a creator license to sell paid games, run promotions and sell build skills.', '免费游戏无需创作者许可即可发布。获取创作者许可后即可出售付费游戏、开展促销和出售构建技能。')
                : t('The project owner needs a valid creator license to sell paid games or run promotions.', '项目所有者需要有效的创作者许可才能出售付费游戏或开展促销。')}
            </Notice>
          )}
          {canMonetize && s.paid_games_enabled && !ownerReady && (
            <Notice tone={priced ? 'warn' : 'info'} actions={!acc ? <Button size="sm" variant="primary" to="/console/earnings">{t('Set up my selling account', '开通我的收款商户账户')}</Button> : undefined}>
              {priced
                ? t('Players cannot buy this game or its build skill until the owner\'s selling account is ready.', '在所有者的收款商户账户就绪之前，玩家无法购买这款游戏或其构建技能。')
                : acc ? t('The project owner has to set up a selling account before this game can have a price.', '项目所有者开通收款商户账户后，才能为这款游戏定价。')
                : t('To set a price, set up your selling account first. Players pay you there directly, in US dollars.', '要设置价格，请先开通收款商户账户。玩家会以美元直接付款到该账户。')}
            </Notice>
          )}
          <div className="ap-split even">
            <div className="hc-col" style={{ gap: 20 }}>
              <section className="ap-panel">
                <header>
                  <h3><Label help={t('The regular price players pay to own the game, in US dollars. Free games can be played by anyone. The platform commission and the card fee of our payment provider are taken from each sale.', '玩家购买这款游戏的原价（美元）。免费游戏任何人都能玩。每笔销售会扣除平台抽成和支付服务商的支付手续费。')}>{t('Price', '价格')}</Label></h3>
                  <span className="hc-spacer" />
                  {priceText === null && s.paid_games_enabled && canDo('pricing') && (
                    activeJam ? (
                      <Button size="sm" disabled title={t('This game is in an active Game Jam and must stay free until voting ends.', '这款游戏正在参加进行中的游戏创作节，在投票结束前必须保持免费。')}>
                        {t('Change', '修改')}
                      </Button>
                    ) : !canMonetize || !ownerReady ? (
                      reg > 0 ? (
                        <Button size="sm" onClick={() => void saveFree()} disabled={busy === 'price' || !!data.sale?.running} title={data.sale?.running ? t('End the sale before changing the price.', '请先结束特价再修改价格。') : undefined}>
                          {t('Make free', '改为免费')}
                        </Button>
                      ) : !acc && !canMonetize ? (
                        <Button size="sm" to="/license">{t('Get a creator license', '获取创作者许可')}</Button>
                      ) : (
                        <Button size="sm" disabled>{t('Change', '修改')}</Button>
                      )
                    ) : (
                      <Button size="sm" onClick={() => setPriceText((reg / 100).toFixed(2))} disabled={!!data.sale?.running} title={data.sale?.running ? t('End the sale to change the regular price.', '结束特价后才能修改原价。') : undefined}>
                        {t('Change', '修改')}
                      </Button>
                    )
                  )}
                </header>
                {activeJam && (
                  <Notice tone="info">
                    {t('This game is entered in an active Game Jam ({title}) and must stay free until voting ends on {date}.', '这款游戏已参加进行中的游戏创作节（{title}），在 {date} 投票结束前必须保持免费。', { title: activeJam.title, date: date(activeJam.voting_ends_at) })}
                  </Notice>
                )}
                {priceText === null ? (
                  <b style={{ fontSize: 32, fontVariantNumeric: 'tabular-nums' }}>{reg > 0 ? usd(reg) : t('Free', '免费')}</b>
                ) : (
                  <div className="hc-row wrap">
                    <span className="hc-mute">$</span>
                    <Input style={{ width: 120 }} mono inputMode="decimal" value={priceText} onChange={(e) => setPriceText(e.target.value)} autoFocus aria-label={t('Price in US dollars', '价格（美元）')} />
                    <Button size="sm" variant="primary" onClick={savePrice} disabled={busy === 'price'}>{t('Save', '保存')}</Button>
                    <Button size="sm" variant="ghost" onClick={() => setPriceText(null)}>{t('Cancel', '取消')}</Button>
                  </div>
                )}
                {data.split ? <KeyValue items={[[t('Platform fee', '平台抽成'), usd(data.split.cut ?? data.split.fee)], [t('You receive per sale, before the card fee', '每笔销售你获得（未扣支付手续费）'), usd(data.split.net), 'good']]} />
                  : <p className="hc-small">{s.paid_games_enabled ? t('Free to play. Set a price between {min} and {max} to sell it; the platform keeps {cut}% of each sale.', '目前免费。可在 {min} 至 {max} 之间定价销售，平台从每笔销售中收取 {cut}%。', { min: usd(s.game_price_min_cents), max: usd(s.game_price_max_cents), cut: s.platform_fee_percent }) + processingNote(s) : t('Paid games are turned off on this platform.', '平台暂未开放付费游戏。')}</p>}
              </section>
              <fieldset className="ap-readonly" disabled={readOnly || (!canMonetize && !data.sale?.running)}>
                {s.paid_games_enabled && data.sale && <SaleCard id={id} regular={reg} sale={data.sale as SaleView} canMonetize={canMonetize} reload={reload} />}
              </fieldset>
              <fieldset className="ap-readonly" disabled={readOnly || !canMonetize}>
                {s.paid_games_enabled && s.trials_enabled !== false && data.trial && <FreeTrial id={id} paid={p.price_cents > 0} trial={data.trial} max={Number(s.trial_max_minutes) || 120} reload={reload} />}
              </fieldset>
            </div>
            <div className="hc-col" style={{ gap: 20 }}>
              <fieldset className="ap-readonly" disabled={readOnly || !canMonetize}>
                {s.paid_games_enabled && p.status !== 'removed' && <CouponsCard id={id} paid={p.price_cents > 0} />}
              </fieldset>
              {/* bundles span the owner's games, and the build skill and other stores are the owner's: not a member's */}
              {!acc && s.paid_games_enabled && p.status !== 'removed' && (
                <fieldset className="ap-readonly" disabled={!canMonetize}>
                  <BundlesCard id={p.id} paid={p.price_cents > 0} />
                </fieldset>
              )}
              {!acc && <BuildSkill id={id} p={p} skill={data.skill} canMonetize={canMonetize} ready={ownerReady} reload={reload} />}
              {!acc && p.status !== 'removed' && (p.live_version || versions.some((v) => v.status === 'verified')) && <PublishElsewhereCard id={p.id} />}
            </div>
          </div>
        </div>
      ) : section === 'community' ? (
        <div className="hc-col" style={{ gap: 24 }}>
          <p className="hc-mute">{COMMUNITY_NOTE()}</p>
          {/* a team member edits the store look here; the owner has it on the overview */}
          {acc && p.status !== 'removed' && (
            <fieldset className="ap-readonly" disabled={readOnly}>
              <div className="ap-split even ap-look">
                <section className="ap-panel">
                  <header><h3>{t('Cover', '封面')}</h3></header>
                  <CoverUpload id={id} onChange={() => void reload()} />
                </section>
                <KeyColorPanel id={p.id} slug={p.slug || p.id} title={p.title} initial={(p as any).key_color || null} />
              </div>
            </fieldset>
          )}
          <fieldset className="ap-readonly" disabled={readOnly}>
          <div className="ap-split even">
            <div className="hc-col" style={{ gap: 20 }}>
              {p.status !== 'removed' && <DevlogCard id={id} slug={p.slug} live={p.status === 'live' || (!!p.coming_soon_at && !p.published_at)} />}
              {p.status !== 'removed' && p.status !== 'live' && <PlaytestCard id={id} />}
            </div>
            <div className="hc-col" style={{ gap: 20 }}>
              {p.status !== 'removed' && <ComingSoonCard id={id} onChange={reload} />}
              {p.status === 'live' && <PlaytestCard id={id} />}
              {p.status !== 'removed' && p.player_features && <PlayerFeaturesCard slug={p.slug} live={p.status === 'live'} initial={p.player_features} />}
            </div>
          </div>
          </fieldset>
        </div>
      ) : (
        <div className="ap-flow">
          <div className="ap-stats cols-3">
            <Stat to={`/console/p/${id}/analytics`} label={t('Online now', '当前在线')} value={num(data.online?.online.live ?? 0)} sub={t('{n} in rooms · see analytics', '{n} 人在房间中 · 查看数据分析', { n: num(data.online?.rooms.players_in_rooms ?? 0) })} />
            <Stat label={t('Plays', '游玩次数')} value={num(p.plays)} sub={`${num(sum30('plays'))} ${t('in 30 days', '近 30 天')}`} />
            <Stat label={t('Time played', '游玩时长')} value={playTime(p.minutes * 60)} sub={`${playTime(sum30('seconds'))} ${t('in 30 days', '近 30 天')}`} />
            <Stat label={t('Rating', '评分')} value={p.rating != null ? p.rating.toFixed(1) : '—'} sub={count(p.rating_count, 'rating', 'ratings', '个评分')} />
            <Stat label={t('Game sales', '游戏销量')} value={num(data.sales.n)} sub={`${usd(data.sales.net)} ${t('to you', '归你所得')}`} />
            <Stat label={t('Skill sales', '技能销量')} value={num(data.skill?.sales?.n || 0)} sub={`${usd(data.skill?.sales?.net || 0)} ${t('to you', '归你所得')}`} />
          </div>

          <div className="ap-split side">
            <div className="hc-col" style={{ gap: 16 }}>
              <ProjectVersionsCard id={id} project={p} initial={versions} total={data.versions_total ?? versions.length} open={open} setOpen={setOpen} />

              <section className="ap-panel">
                <header><h3>{t('Last 30 days', '近 30 天')}</h3></header>
                <div className="hc-col" style={{ gap: 20 }}>
                  <ChartBlock label={t('Plays per day', '每日游玩次数')} value={num(sum30('plays'))}><Bars data={plays} tip={(d) => `${d.label} · ${d.value}`} /></ChartBlock>
                  <ChartBlock label={t('Minutes played per day', '每日游玩分钟数')} value={playTime(sum30('seconds'))}><Bars data={mins} tip={(d) => `${d.label} · ${d.value} min`} /></ChartBlock>
                </div>
              </section>

              {s.feedback_enabled !== false && <FeedbackQueue projectId={id} stamp={fbStamp} />}

              <Fold className="surface" title={t('Look', '外观')} summary={t('Cover and theme colour', '封面和主题色')} open={!p.cover && p.status !== 'removed'}>
                <div className="ap-split even ap-look">
                  {p.status !== 'removed' && (
                    <section className="ap-panel">
                      <header><h3>{t('Cover', '封面')}</h3></header>
                      <CoverUpload id={id} onChange={() => void reload()} />
                    </section>
                  )}
                  <KeyColorPanel id={p.id} slug={p.slug || p.id} title={p.title} initial={(p as any).key_color || null} />
                </div>
              </Fold>

              <ProjectErrorsCard id={id} initial={data.errors} total={data.errors_total ?? data.errors.length} />
            </div>

            <aside className="hc-col" style={{ gap: 16 }}>
              {data.store && <StoreStanding id={id} st={data.store} live={data.project.status === 'live'} onChange={() => void reload()} />}
              {data.metadata && <StoreMetadata m={data.metadata} />}
              {p.status !== 'removed' && (
                <section className="ap-panel">
                  <header><h3>{t('Upload build', '上传构建')}</h3></header>
                  <UploadBuildCard id={id} onDeployed={() => void reload()} />
                </section>
              )}
              <Fold className="surface" title={t('Project settings', '项目设置')}>
              <section className="ap-panel">
                <header><h3>{t('Details', '详情')}</h3></header>
                <KeyValue items={[
                  [t('Address', '地址'), `/g/${p.slug}`, 'mono'],
                  [t('Working files', '工作区文件'), `${data.files.count} · ${bytes(data.files.bytes)}`],
                  [t('Storage', '存储空间'), <span style={data.files.bytes > data.files.storage_bytes ? { color: 'var(--bad)' } : undefined}>{t('{used} of {size} ({pct}%)', '已用 {used}，共 {size}（{pct}%）', { used: bytes(data.files.bytes), size: bytes(data.files.storage_bytes), pct: Math.round((data.files.bytes / Math.max(1, data.files.storage_bytes)) * 100) })}{data.files.request?.status === 'pending' && <span className="hc-mute"> · {t('asked for {size}', '已申请 {size}', { size: bytes(data.files.request.bytes) })}</span>}</span>],
                  [t('Tags', '标签'), p.tags.map(genreName).join(', ') || '—'],
                  [t('Rating', '评分'), <Stars rating={p.rating} count={p.rating_count} />],
                  [t('Project id', '项目 ID'), p.id, 'mono'],
                ]} />
              </section>
              {p.status !== 'removed' && (
                <section className="ap-panel">
                  <header><h3>{t('Delete project', '删除项目')}</h3></header>
                  <p className="hc-small">{p.status === 'live'
                    ? t('Take the game offline before you delete it. A game someone has bought cannot be deleted; take it offline instead.', '删除前请先下线游戏。已有人购买的游戏无法删除，请改为下线。')
                    : t('Frees a place under your project limit. A game someone has bought cannot be deleted.', '释放一个项目名额。已有人购买的游戏无法删除。')}</p>
                  <div><Button variant="danger" size="sm" onClick={remove} disabled={p.status === 'live' || busy === 'del'}>{t('Delete project', '删除项目')}</Button></div>
                </section>
              )}
              </Fold>
              <ProjectActivityCard id={id} initial={data.events} total={data.events_total ?? data.events.length} />
            </aside>
          </div>
        </div>
      )}

      {(preview || pvOpen) && (() => {
        const capture = (compact: boolean) => s.feedback_enabled !== false ? <CaptureButtons compact={compact} supported={canCapture} version={p.preview_version} capture={(pic) => stage.current!.capture(pic)}
          fullscreen={() => !!stage.current?.isActive()} onShot={(sh) => { if (stage.current?.isActive()) stage.current.exit(); (document.activeElement as HTMLElement | null)?.blur?.(); setShot(sh); }} /> : null;
        return (
          <Modal wide game onClose={closePreview}><div className="stack">
            <div className="pv-head">
              <div className="pv-head-id">
                <b className="clip">{p.title}</b>
                <Badge tone="info">{t('Preview', '预览')} v{p.preview_version}</Badge>
              </div>
              <Button size="sm" onClick={closePreview}>{t('Close', '关闭')}</Button>
            </div>
            <div className="pv-bar">
              <DeviceSwitch screen={screen} />
              <div className="pv-meta"><PreviewSize frame={screen.frame} /></div>
            </div>
            <div className="fb-stack">
              <div ref={stageBox} inert={shot ? true : undefined}>
                {pvOpen?.error && !preview && <Notice tone="bad" role="alert" actions={<Button size="sm" onClick={() => void playPreview()}>{t('Retry', '重试')}</Button>}>{pvOpen.error}</Notice>}
                <Suspense fallback={null}><Stage ctl={stage} poster={null} seed={p.slug} url={preview} starting={!preview && !pvOpen?.error} orientation={previewOrient} viewport={screen.viewport} controls={versions.find((v) => versionNumber(v) === p.preview_version)?.controls ?? null} onQuit={closePreview} tools={capture(false)} badge={capture(true)} onCaptureHook={setCanCapture} /></Suspense>
              </div>
              {shot && <div className="fb-over"><FeedbackEditor projectId={id} shot={shot} onCancel={() => setShot(null)} onDone={() => { setShot(null); setFbStamp((n) => n + 1); }} /></div>}
            </div>
            <TestPlayers projectId={id} />
            <p className="hc-small">{t('Only you can open the preview. Playing it without errors also counts as verification when the automatic check cannot run the game.', '预览仅你本人可见。当自动检查无法运行游戏时，你无错误地试玩一段时间也算通过验证。')}</p>
          </div></Modal>
        );
      })()}
    </div>
  );
}

const VER_PER = 10, ERR_PER = 10, ACT_PER = 15;

function ProjectVersionsCard({ id, project: p, initial, total, open, setOpen }: { id: string; project: any; initial: any[]; total: number; open: number | null; setOpen: (v: number | null) => void }) {
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState<any[]>(() => initial.slice(0, VER_PER));
  const [countTotal, setCountTotal] = useState(total);
  const [loading, setLoading] = useState(false);

  useEffect(() => { setPage(1); }, [id]);
  useEffect(() => {
    if (page === 1) { setRows(initial.slice(0, VER_PER)); setCountTotal(total); setLoading(false); return; }
    let live = true; setLoading(true);
    api<{ versions: any[]; total: number }>(`/console/projects/${id}/versions?page=${page}&per_page=${VER_PER}`)
      .then((r) => { if (live) { setRows(r.versions); setCountTotal(r.total); } }, () => {})
      .finally(() => live && setLoading(false));
    return () => { live = false; };
  }, [id, page, initial, total]);

  return (
    <section className="ap-panel" style={{ padding: 0, overflow: 'hidden', gap: 0 }}>
      <header style={{ padding: '22px 24px 16px' }}>
        <h3>{t('Versions', '版本')}</h3>
        <span className="hc-spacer" />
        <span className="hc-small">{VERSIONS_ASIDE()}</span>
      </header>
      <div>
        {loading ? <Skeleton>{rows.map((v, idx) => <SkVersion key={versionNumber(v) ?? idx} />)}</Skeleton> : rows.length ? rows.map((v, idx) => {
          const ver = versionNumber(v);
          const isOpen = ver !== null && open === ver;
          const fileCount = versionFileCount(v);
          const filesText = fileCount !== null ? `${fileCount} · ${bytes(v.bytes)}` : bytes(v.bytes);
          return (
          <div className={'ver' + (isOpen ? ' open' : '')} key={ver ?? idx}>
            <button onClick={() => ver !== null && setOpen(isOpen ? null : ver)} aria-expanded={isOpen}>
              <span className="chev" aria-hidden="true" />
              <b className="hc-code">{ver !== null ? `v${ver}` : 'v—'}</b><StatusBadge status={v.status} />
              {ver !== null && p.live_version === ver && <Badge tone="good" dot={false}>{t('Live', '线上')}</Badge>}
              {ver !== null && p.preview_version === ver && <Badge tone="info" dot={false}>{t('Preview', '预览')}</Badge>}
              {v.human_ok && <Badge dot={false}>{t('Verified by play', '试玩验证')}</Badge>}
              <span className="hc-mute clip" style={{ flex: 1, fontSize: 13 }}>{v.note || stageText(v.stage)}</span>
              <span className="hc-small" style={{ whiteSpace: 'nowrap' }}>{ago(v.created_at)}</span>
            </button>
            {isOpen && (
              <div className="body">
                <div className="hc-col" style={{ gap: 12 }}>{v.report?.summary && <p>{v.report.summary}</p>}<Report v={v} /></div>
                <div className="hc-col" style={{ gap: 12 }}>
                  {v.screenshot ? <a href={v.screenshot} target="_blank" rel="noreferrer"><img src={v.screenshot} alt={t('Verification screenshot', '验证截图')} /></a> : <EmptyState compact title={t('No screenshot', '暂无截图')} />}
                  <KeyValue items={[
                    [t('Files', '文件'), filesText],
                    v.report?.metrics && [t('Load time', '加载耗时'), `${v.report.metrics.loadMs} ms`],
                    v.report?.metrics && [t('Frame rate in check', '检查帧率'), `${v.report.metrics.fps} fps`],
                    [t('Created', '创建于'), dateTime(v.created_at)],
                    v.published_at && [t('Published', '发布于'), dateTime(v.published_at)],
                  ]} />
                </div>
                {v.compat && <VersionCompat c={v.compat} />}
              </div>
            )}
          </div>
          );
        }) : <p className="hc-mute" style={{ padding: '0 24px 24px' }}>{t('No version yet. Ask your agent to run deploy_preview.', '还没有版本。让你的智能体执行 deploy_preview。')}</p>}
      </div>
      <div style={{ padding: '0 24px' }}><ListPager flush page={page} total={countTotal} perPage={VER_PER} onPage={setPage} /></div>
    </section>
  );
}

function ProjectErrorsCard({ id, initial, total }: { id: string; initial: any[]; total: number }) {
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState<any[]>(() => initial.slice(0, ERR_PER));
  const [countTotal, setCountTotal] = useState(total);
  const [loading, setLoading] = useState(false);

  useEffect(() => { setPage(1); }, [id]);
  useEffect(() => {
    if (page === 1) { setRows(initial.slice(0, ERR_PER)); setCountTotal(total); setLoading(false); return; }
    let live = true; setLoading(true);
    api<{ errors: any[]; total: number }>(`/console/projects/${id}/errors?page=${page}&per_page=${ERR_PER}`)
      .then((r) => { if (live) { setRows(r.errors); setCountTotal(r.total); } }, () => {})
      .finally(() => live && setLoading(false));
    return () => { live = false; };
  }, [id, page, initial, total]);

  if (!countTotal && !rows.length) return null;
  return (
    <section className="ap-sec">
      <header>
        <h2>{t('Errors players hit', '玩家遇到的错误')}</h2>
        <span className="hc-spacer" />
        <span className="hc-small">{t('Reported by the game', '游戏自己上报的')}</span>
      </header>
      <div>
        {loading ? <Skeleton><SkTable className="ap-project-errors" rows={rows.length || 3} head={[t('Message', '信息'), t('Version', '版本'), t('Count', '次数'), t('Last seen', '最近出现')]} num={[2, 3]} /></Skeleton> : <Table className="ap-project-errors">
          <thead><tr><th>{t('Message', '信息')}</th><th>{t('Version', '版本')}</th><th className="n">{t('Count', '次数')}</th><th className="n">{t('Last seen', '最近出现')}</th></tr></thead>
          <tbody>{rows.map((e: any, i: number) => <tr key={`${page}-${i}`}><td className="hc-code" style={{ color: 'var(--bad)' }}>{e.message}</td><td>v{e.version} · {e.env}</td><td className="n">{e.count}</td><td className="n">{ago(e.last_at)}</td></tr>)}</tbody>
        </Table>}
        <ListPager flush page={page} total={countTotal} perPage={ERR_PER} onPage={setPage} />
      </div>
    </section>
  );
}

function ProjectActivityCard({ id, initial, total }: { id: string; initial: any[]; total: number }) {
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState<any[]>(() => initial.slice(0, ACT_PER));
  const [countTotal, setCountTotal] = useState(total);
  const [loading, setLoading] = useState(false);

  useEffect(() => { setPage(1); }, [id]);
  useEffect(() => {
    if (page === 1) { setRows(initial.slice(0, ACT_PER)); setCountTotal(total); setLoading(false); return; }
    let live = true; setLoading(true);
    api<{ events: any[]; total: number }>(`/console/projects/${id}/events?page=${page}&per_page=${ACT_PER}`)
      .then((r) => { if (live) { setRows(r.events); setCountTotal(r.total); } }, () => {})
      .finally(() => live && setLoading(false));
    return () => { live = false; };
  }, [id, page, initial, total]);

  return (
    <section className="ap-panel">
      <header><h3>{t('Activity', '动态')}</h3></header>
      <div>
        {loading ? <Skeleton><SkActivityRows n={rows.length || 3} /></Skeleton> : rows.length ? (
          <div className="ap-list">
            {rows.map((e: any, i: number) => {
              const detail = `${e.version ? `v${e.version} ` : ''}${eventDetail(e.detail)}`.trim();
              return (
                <div key={`${page}-${i}`}>
                  <span className="ap-act-item">
                    <Badge dot={false}>{eventKind(e.kind)}</Badge>
                    {detail && <small>{detail}</small>}
                  </span>
                  <span className="r hc-small">{ago(e.created_at)}</span>
                </div>
              );
            })}
          </div>
        ) : <span className="hc-mute">{t('Nothing yet.', '暂无动态。')}</span>}
      </div>
      <ListPager flush compact page={page} total={countTotal} perPage={ACT_PER} onPage={setPage} />
    </section>
  );
}
