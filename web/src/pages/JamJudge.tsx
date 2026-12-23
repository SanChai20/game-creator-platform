// Independent & internal jury scoring workspace: /jams/<slug>/judge
import { useEffect, useMemo, useState } from 'react';
import { api, dateTime, Fail, getLang, Link, loginUrl, num, t, useAct, useApp, useData, useLang } from '../lib';
import { Badge, Button, EmptyState, Field, Icon, Input, Notice, Segmented, Select, Textarea, keyStyle, setDocumentKeyColor, wordFit } from '../ui';
import { JamSkeleton } from '../jam-ui';

interface JudgeJam {
  id: string;
  slug: string;
  kind: 'jam' | 'festival';
  title: string;
  theme: string | null;
  criteria: string[];
  criteria_labels?: string[];
  phase: string;
  results_status?: 'open' | 'auditing' | 'jury_review' | 'frozen';
  results_frozen_at?: number | null;
}

interface JudgeEntry {
  project_id: string;
  slug: string;
  title: string;
  tagline: string | null;
  author: string;
  cover: string | null;
  price_cents: number;
  locked_version: number | null;
  submitted_at: number;
  has_conflict: boolean;
}

interface SavedScore {
  project_id: string;
  scores: Record<string, number>;
  note: string | null;
  at: number;
}

interface SavedRanking {
  batch_id: string;
  round: 1 | 2;
  order: string[];
  note: string | null;
  at: number;
}

interface JudgeData {
  jam: JudgeJam;
  judge: { user_id: string; is_independent: boolean; added_at: number };
  entries: JudgeEntry[];
  my_scores: SavedScore[];
  my_rankings: SavedRanking[];
  frozen: boolean;
  results_status: string;
  results_frozen_at: number | null;
  mfa_setup: boolean;
  mfa_verified: boolean;
}

function EntryScoreCard({
  slug,
  entry,
  criteria,
  criterionLabel,
  saved,
  frozen,
  onSaved,
}: {
  slug: string;
  entry: JudgeEntry;
  criteria: string[];
  criterionLabel: (c: string) => string;
  saved: SavedScore | undefined;
  frozen: boolean;
  onSaved: () => Promise<unknown> | void;
}) {
  const { busy, act } = useAct();
  const [scores, setScores] = useState<Record<string, string>>({});
  const [note, setNote] = useState('');

  useEffect(() => {
    const next: Record<string, string> = {};
    for (const c of criteria) {
      const val = saved?.scores?.[c];
      next[c] = val != null ? String(val) : '';
    }
    setScores(next);
    setNote(saved?.note || '');
  }, [entry.project_id, saved?.at, criteria.join('|')]);

  const filledCount = criteria.filter((c) => {
    const n = Number(scores[c]);
    return Number.isInteger(n) && n >= 1 && n <= 5;
  }).length;
  const completeSaved = !!saved && criteria.every((c) => {
    const n = saved.scores?.[c];
    return Number.isInteger(n) && n >= 1 && n <= 5;
  });
  const partialSaved = !!saved && !completeSaved && Object.keys(saved.scores || {}).length > 0;

  const save = () =>
    act('score:' + entry.project_id, async () => {
      const payload: Record<string, number> = {};
      for (const c of criteria) {
        const raw = scores[c];
        if (!raw) continue;
        const val = Math.round(Number(raw));
        if (!Number.isInteger(val) || val < 1 || val > 5) {
          throw new Error(t('Score every criterion from 1 to 5.', '每个评分维度须填写 1 到 5 的整数。'));
        }
        payload[c] = val;
      }
      if (!Object.keys(payload).length) {
        throw new Error(t('Choose at least one score before saving.', '请至少选择一个分数后再保存。'));
      }
      await api(`/jams/${encodeURIComponent(slug)}/judge/scores`, {
        body: {
          project_id: entry.project_id,
          scores: payload,
          ...(note.trim() ? { note: note.trim() } : {}),
        },
      });
      await onSaved();
    }, t('Scores saved.', '评分已保存。'));

  return (
    <article className="hc-surface hc-pad hc-col" style={{ gap: 14 }}>
      <div className="hc-row wrap" style={{ gap: 12, alignItems: 'center', justifyContent: 'space-between' }}>
        <div className="hc-row" style={{ gap: 12, alignItems: 'center', minWidth: 0 }}>
          {entry.cover ? (
            <img
              src={entry.cover}
              alt=""
              loading="lazy"
              style={{ width: 72, height: 48, objectFit: 'cover', borderRadius: 'var(--r-ctrl, 12px)', flexShrink: 0 }}
            />
          ) : (
            <div
              className="surface-sub"
              aria-hidden="true"
              style={{ width: 72, height: 48, borderRadius: 'var(--r-ctrl, 12px)', display: 'grid', placeItems: 'center', flexShrink: 0 }}
            >
              <Icon kind="grid" />
            </div>
          )}
          <div className="hc-col" style={{ gap: 2, minWidth: 0 }}>
            <div className="hc-row wrap" style={{ gap: 8, alignItems: 'center' }}>
              <b style={{ fontSize: 'var(--fs-lg)' }}>{entry.title}</b>
              {entry.locked_version ? <Badge dot={false}>v{entry.locked_version}</Badge> : null}
              {entry.has_conflict ? (
                <Badge tone="warn" dot={false}>{t('Conflict of interest', '利益回避')}</Badge>
              ) : completeSaved ? (
                <Badge tone="good" dot={false}>{t('Scored', '已评分')}</Badge>
              ) : partialSaved ? (
                <Badge tone="info" dot={false}>{t('Partial', '部分评分')}</Badge>
              ) : (
                <Badge dot={false}>{t('Not scored', '待评分')}</Badge>
              )}
            </div>
            <span className="hc-small hc-mute">
              {t('By {name}', '作者：{name}', { name: entry.author })}
              {entry.tagline ? ` · ${entry.tagline}` : ''}
            </span>
          </div>
        </div>
        <div className="hc-row" style={{ gap: 8 }}>
          <Button size="sm" variant="ghost" to={`/g/${encodeURIComponent(entry.slug)}`}>{t('Open game', '打开游戏')}</Button>
        </div>
      </div>

      {entry.has_conflict ? (
        <Notice tone="warn">
          {t('You own or collaborate on this project, so you cannot score or rank it.', '你是该作品的所有者或协作者，按回避规则无法为它评分或排序。')}
        </Notice>
      ) : (
        <div className="hc-col" style={{ gap: 12 }}>
          <div className="hc-col" style={{ gap: 10 }}>
            {criteria.map((c) => {
              const opts: [string, string][] = ['1', '2', '3', '4', '5'].map((v) => [v, v]);
              return (
                <div key={c} className="surface-sub hc-row wrap" style={{ gap: 12, padding: '10px 12px', borderRadius: 'var(--r-ctrl, 12px)', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ fontWeight: 600 }}>{criterionLabel(c)}</span>
                  {frozen ? (
                    <Badge dot={false}>{scores[c] ? `${scores[c]} / 5` : '—'}</Badge>
                  ) : (
                    <Segmented
                      value={scores[c] || ''}
                      onChange={(v) => setScores((prev) => ({ ...prev, [c]: v }))}
                      options={opts}
                    />
                  )}
                </div>
              );
            })}
          </div>

          {!frozen ? (
            <>
              <Field label={t('Judge note (optional)', '评审备注（选填）')}>
                <Input
                  value={note}
                  maxLength={1000}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder={t('Private note for the audit record', '供审计记录使用的备注')}
                />
              </Field>
              <div className="hc-row wrap" style={{ gap: 10, alignItems: 'center', justifyContent: 'space-between' }}>
                <span className="hc-small hc-mute">
                  {t('{done} / {total} criteria selected', '已选 {done} / {total} 个维度', { done: num(filledCount), total: num(criteria.length) })}
                  {saved?.at ? ` · ${t('Last saved {date}', '上次保存：{date}', { date: dateTime(saved.at) })}` : ''}
                </span>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={busy === 'score:' + entry.project_id || filledCount === 0}
                  loading={busy === 'score:' + entry.project_id}
                  onClick={() => void save()}
                >
                  {saved ? t('Update score', '更新评分') : t('Save score', '保存评分')}
                </Button>
              </div>
            </>
          ) : saved?.note ? (
            <p className="hc-small hc-mute">{saved.note}</p>
          ) : null}
        </div>
      )}
    </article>
  );
}

function RankingsPanel({
  slug,
  entries,
  savedRankings,
  frozen,
  onSaved,
}: {
  slug: string;
  entries: JudgeEntry[];
  savedRankings: SavedRanking[];
  frozen: boolean;
  onSaved: () => Promise<unknown> | void;
}) {
  const { busy, act } = useAct();
  const [batchId, setBatchId] = useState('r1-b1');
  const [round, setRound] = useState<'1' | '2'>('1');
  const [order, setOrder] = useState<string[]>([]);
  const [note, setNote] = useState('');

  const eligible = useMemo(() => entries.filter((e) => !e.has_conflict), [entries]);
  const entryById = useMemo(() => new Map(entries.map((e) => [e.project_id, e])), [entries]);
  const remaining = useMemo(() => eligible.filter((e) => !order.includes(e.project_id)), [eligible, order]);

  const move = (idx: number, delta: number) => {
    setOrder((prev) => {
      const next = [...prev];
      const to = idx + delta;
      if (to < 0 || to >= next.length) return prev;
      [next[idx], next[to]] = [next[to], next[idx]];
      return next;
    });
  };

  const loadBatch = (r: SavedRanking) => {
    setBatchId(r.batch_id);
    setRound(r.round === 2 ? '2' : '1');
    setOrder(r.order.filter((pid) => eligible.some((e) => e.project_id === pid)));
    setNote(r.note || '');
  };

  const save = () =>
    act('save-ranking', async () => {
      if (!batchId.trim()) throw new Error(t('Enter a batch ID.', '请填写批次 ID。'));
      if (order.length < 2) throw new Error(t('Add at least 2 entries to rank.', '请至少添加 2 个作品再进行排序。'));
      await api(`/jams/${encodeURIComponent(slug)}/judge/rankings`, {
        body: {
          batch_id: batchId.trim(),
          round: round === '2' ? 2 : 1,
          order,
          ...(note.trim() ? { note: note.trim() } : {}),
        },
      });
      await onSaved();
    }, t('Ranking saved.', '排序已保存。'));

  return (
    <div className="hc-col" style={{ gap: 16 }}>
      {!frozen && (
        <section className="hc-surface hc-pad hc-col" style={{ gap: 14 }}>
          <div className="hc-col" style={{ gap: 4 }}>
            <h2 style={{ fontSize: 'var(--fs-xl)' }}>{t('Submit a batch ranking', '提交批次排序')}</h2>
            <p className="hc-small hc-mute">
              {t('Order at least two eligible entries from best (1st) to lowest in this batch. Saving the same batch ID replaces your previous ranking for it.', '请将本批次至少 2 个可评审作品按从高到低排序。保存相同批次 ID 会覆盖你之前提交的该批次排序。')}
            </p>
          </div>
          <div className="hc-row wrap" style={{ gap: 12 }}>
            <div style={{ flex: '1 1 220px' }}>
              <Field label={t('Batch ID', '批次 ID')}>
                <Input value={batchId} maxLength={64} onChange={(e) => setBatchId(e.target.value)} placeholder="r1-b1" />
              </Field>
            </div>
            <div style={{ flex: '1 1 220px' }}>
              <Field label={t('Round', '轮次')}>
                <Select value={round} onChange={(e) => setRound(e.target.value === '2' ? '2' : '1')}>
                  <option value="1">{t('Round 1 (qualifying)', '第 1 轮（分组初筛）')}</option>
                  <option value="2">{t('Round 2 (finalists)', '第 2 轮（决赛排位）')}</option>
                </Select>
              </Field>
            </div>
          </div>

          <div className="hc-col" style={{ gap: 8 }}>
            <b className="hc-small">{t('Your ranked order (1st first)', '你的排序（第 1 名在前）')}</b>
            {order.length === 0 ? (
              <p className="hc-small hc-mute">{t('No entries added yet. Pick entries from the list below.', '尚未添加作品，请从下方列表中加入。')}</p>
            ) : (
              <div className="hc-col" style={{ gap: 8 }}>
                {order.map((pid, idx) => {
                  const e = entryById.get(pid);
                  return (
                    <div key={pid} className="surface-sub hc-row wrap" style={{ gap: 10, padding: '10px 12px', borderRadius: 'var(--r-ctrl, 12px)', alignItems: 'center', justifyContent: 'space-between' }}>
                      <div className="hc-row" style={{ gap: 10, alignItems: 'center', minWidth: 0 }}>
                        <Badge solid dot={false}>#{idx + 1}</Badge>
                        <b>{e?.title || pid}</b>
                        {e && <span className="hc-small hc-mute">{e.author}</span>}
                      </div>
                      <div className="hc-row" style={{ gap: 6 }}>
                        <Button size="sm" variant="ghost" disabled={idx === 0} onClick={() => move(idx, -1)}>{t('Up', '上移')}</Button>
                        <Button size="sm" variant="ghost" disabled={idx === order.length - 1} onClick={() => move(idx, 1)}>{t('Down', '下移')}</Button>
                        <Button size="sm" variant="ghost" onClick={() => setOrder((prev) => prev.filter((id) => id !== pid))}>{t('Remove', '移除')}</Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {remaining.length > 0 && (
            <div className="hc-col" style={{ gap: 8 }}>
              <b className="hc-small">{t('Add entries to this batch', '向本批次添加作品')}</b>
              <div className="hc-row wrap" style={{ gap: 8 }}>
                {remaining.map((e) => (
                  <Button
                    key={e.project_id}
                    size="sm"
                    variant="secondary"
                    onClick={() => setOrder((prev) => [...prev, e.project_id])}
                  >
                    + {e.title}
                  </Button>
                ))}
              </div>
            </div>
          )}

          <Field label={t('Ranking note (optional)', '排序备注（选填）')}>
            <Textarea rows={2} value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} placeholder={t('Optional notes on your comparison', '可选的比较说明')} />
          </Field>

          <div className="hc-row wrap" style={{ gap: 10, justifyContent: 'flex-end' }}>
            <Button size="sm" variant="ghost" disabled={!order.length} onClick={() => setOrder([])}>{t('Clear', '清空')}</Button>
            <Button
              size="sm"
              variant="primary"
              disabled={busy === 'save-ranking' || !batchId.trim() || order.length < 2}
              loading={busy === 'save-ranking'}
              onClick={() => void save()}
            >
              {t('Save ranking', '保存排序')}
            </Button>
          </div>
        </section>
      )}

      <section className="hc-surface hc-pad hc-col" style={{ gap: 12 }}>
        <h2 style={{ fontSize: 'var(--fs-xl)' }}>{t('Your saved rankings', '你已保存的排序')}</h2>
        {savedRankings.length === 0 ? (
          <p className="hc-small hc-mute">{t('No batch rankings saved yet.', '尚未保存任何批次排序。')}</p>
        ) : (
          <div className="hc-col" style={{ gap: 10 }}>
            {savedRankings.map((r) => (
              <div key={r.batch_id} className="surface-sub hc-col" style={{ gap: 8, padding: '12px 14px', borderRadius: 'var(--r-ctrl, 12px)' }}>
                <div className="hc-row wrap" style={{ gap: 8, alignItems: 'center', justifyContent: 'space-between' }}>
                  <div className="hc-row wrap" style={{ gap: 8, alignItems: 'center' }}>
                    <b className="hc-code">{r.batch_id}</b>
                    <Badge dot={false}>{r.round === 2 ? t('Round 2', '第 2 轮') : t('Round 1', '第 1 轮')}</Badge>
                    <span className="hc-small hc-mute">{dateTime(r.at)}</span>
                  </div>
                  {!frozen && (
                    <Button size="sm" variant="ghost" onClick={() => loadBatch(r)}>{t('Edit', '编辑')}</Button>
                  )}
                </div>
                <div className="hc-row wrap" style={{ gap: 8 }}>
                  {r.order.map((pid, idx) => (
                    <Badge key={pid} dot={false}>#{idx + 1} {entryById.get(pid)?.title || pid}</Badge>
                  ))}
                </div>
                {r.note && <p className="hc-small hc-mute">{r.note}</p>}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

/** /jams/<slug>/judge: scoring and ranking workspace for assigned judges only. */
export function JamJudgePage({ slug }: { slug: string }) {
  const { user } = useApp();
  const lang = useLang();
  const [tab, setTab] = useState<'rubric' | 'rankings'>('rubric');
  const { data, error, reload } = useData<JudgeData>(
    user ? `/jams/${encodeURIComponent(slug)}/judge?lang=${encodeURIComponent(lang)}` : null,
  );

  useEffect(() => {
    if (data?.jam) {
      document.title = `${t('Judge scoring', '评委评分')} · ${data.jam.title}`;
      setDocumentKeyColor(data.jam.slug);
    }
  }, [data]);

  if (!user) {
    return (
      <div className="pl-hero">
        <EmptyState
          title={t('Sign in to judge', '登录后进入评审')}
          action={<Button variant="primary" href={loginUrl(`/jams/${encodeURIComponent(slug)}/judge`)}>{t('Sign in', '登录')}</Button>}
        >
          {t('Only assigned judges can view and submit scores for this event.', '仅受指派的评委可查看并提交本活动的评分。')}
        </EmptyState>
      </div>
    );
  }

  if (error && !data) {
    if (error.status === 404) {
      return (
        <div className="pl-hero">
          <EmptyState
            title={t('No such event', '找不到该活动')}
            action={<Button to="/jams">{t('All jams and festivals', '全部活动')}</Button>}
          />
        </div>
      );
    }
    if (error.status === 403 && error.code === 'not_a_judge') {
      return (
        <div className="pl-hero">
          <EmptyState
            title={t('Judges only', '仅限评委')}
            action={<Button to={`/jams/${encodeURIComponent(slug)}`}>{t('Back to event', '返回活动页')}</Button>}
          >
            {t('Your account is not on the official judge roster for this event.', '你的账户不在此活动的官方评审团名单中。')}
          </EmptyState>
        </div>
      );
    }
    return <div className="pl-hero"><Fail error={error} retry={reload} /></div>;
  }

  if (!data) return <JamSkeleton />;

  const j = data.jam;
  const criteria = j.criteria || [];
  const label = (c: string) => {
    const idx = criteria.indexOf(c);
    return j.criteria_labels?.[idx] && j.criteria_labels[idx] !== c ? j.criteria_labels[idx] : c;
  };
  const scoreMap = new Map(data.my_scores.map((s) => [s.project_id, s]));
  const eligibleEntries = data.entries.filter((e) => !e.has_conflict);
  const completedCount = eligibleEntries.filter((e) => {
    const s = scoreMap.get(e.project_id);
    return !!s && criteria.length > 0 && criteria.every((c) => Number.isInteger(s.scores[c]) && s.scores[c] >= 1 && s.scores[c] <= 5);
  }).length;
  const ks = keyStyle(j.slug);

  return (
    <div className="hc-col" style={{ gap: 'var(--section-gap)' }}>
      <section className="pl-jam" style={ks}>
        <div className="copy">
          <span className="hc-row wrap">
            <Badge solid>{t('Judge scoring', '评委评分')}</Badge>
            <Badge style={{ background: 'rgb(0 0 0 / .16)', color: 'inherit' }}>
              {data.judge.is_independent ? t('Independent judge', '独立外部评委') : t('Internal judge', '内部评委')}
            </Badge>
            <Badge style={{ background: 'rgb(0 0 0 / .16)', color: 'inherit' }}>
              {data.frozen ? t('Results frozen', '结果已冻结') : t('Open for judging', '评审开放中')}
            </Badge>
          </span>
          <h1 className="hc-display" title={j.title} style={wordFit(j.title)}>{j.title}</h1>
          <p style={{ fontSize: 'var(--fs-lg)', maxWidth: '48ch', opacity: 0.9 }}>
            {t('Your scores and rankings are private to you until results are finalized.', '在结果正式冻结前，你的评分与排序仅对你本人可见。')}
          </p>
          <div className="hc-row wrap" style={{ gap: 8 }}>
            <Button size="sm" variant="tint" to={`/jams/${encodeURIComponent(j.slug)}`}>{t('Back to event', '返回活动页')}</Button>
          </div>
        </div>
        <div className="pl-jam-media" aria-hidden="true">
          <span className="hc-display" style={{ fontSize: 'clamp(42px, 6vw, 88px)', opacity: 0.25 }}>
            {completedCount}/{eligibleEntries.length}
          </span>
        </div>
      </section>

      {data.frozen ? (
        <Notice tone="good" title={t('Results are frozen', '结果已冻结')}>
          {data.results_frozen_at
            ? t('Final standings were frozen on {date}. Your saved scores and rankings are read-only.', '最终结果已于 {date} 冻结。你的评分与排序现为只读。', { date: dateTime(data.results_frozen_at) })
            : t('Final standings are frozen. Your saved scores and rankings are read-only.', '最终结果已冻结。你的评分与排序现为只读。')}
        </Notice>
      ) : !data.mfa_setup ? (
        <Notice tone="warn" title={t('Set up two-factor sign-in or a passkey', '请先开启两步验证或通行密钥')}>
          {t('Saving official jury scores and rankings requires two-factor sign-in or a passkey on your account.', '保存官方评委评分与排序需要账户开启两步验证或添加通行密钥。')}{' '}
          <Link className="hc-link" to="/account#acct-security">{t('Open account security', '前往账户安全')}</Link>
        </Notice>
      ) : !data.mfa_verified ? (
        <Notice tone="info">
          {t('Saving a score or ranking will ask you to confirm it is you with your authenticator app or a passkey.', '保存评分或排序时，系统会请你使用验证器应用或通行密钥确认身份。')}
        </Notice>
      ) : null}

      <div className="hc-row wrap" style={{ gap: 12 }}>
        <div className="surface-sub hc-col" style={{ gap: 4, padding: '12px 16px', borderRadius: 'var(--r-ctrl, 12px)', flex: '1 1 180px' }}>
          <span className="hc-small hc-mute">{t('Rubric progress', '维度评分进度')}</span>
          <b style={{ fontSize: 'var(--fs-xl)' }}>{num(completedCount)} / {num(eligibleEntries.length)}</b>
        </div>
        <div className="surface-sub hc-col" style={{ gap: 4, padding: '12px 16px', borderRadius: 'var(--r-ctrl, 12px)', flex: '1 1 180px' }}>
          <span className="hc-small hc-mute">{t('Ranking batches saved', '已保存排序批次')}</span>
          <b style={{ fontSize: 'var(--fs-xl)' }}>{num(data.my_rankings.length)}</b>
        </div>
        <div className="surface-sub hc-col" style={{ gap: 4, padding: '12px 16px', borderRadius: 'var(--r-ctrl, 12px)', flex: '1 1 180px' }}>
          <span className="hc-small hc-mute">{t('Criteria', '评分项')}</span>
          <b style={{ fontSize: 'var(--fs-md)' }}>
            {criteria.map(label).join(getLang() === 'zh' || getLang() === 'zh-TW' || getLang() === 'ja' ? '、' : ', ')}
          </b>
        </div>
      </div>

      <Segmented
        value={tab}
        onChange={setTab}
        options={[
          ['rubric', t('Rubric scores ({n})', '维度评分（{n}）', { n: data.entries.length })],
          ['rankings', t('Batch rankings ({n})', '批次排序（{n}）', { n: data.my_rankings.length })],
        ]}
      />

      {tab === 'rubric' ? (
        <div className="hc-col" style={{ gap: 14 }}>
          {data.entries.length === 0 ? (
            <p className="hc-mute">{t('No eligible entries to score yet.', '目前没有可评分的参赛作品。')}</p>
          ) : (
            data.entries.map((entry) => (
              <EntryScoreCard
                key={entry.project_id}
                slug={slug}
                entry={entry}
                criteria={criteria}
                criterionLabel={label}
                saved={scoreMap.get(entry.project_id)}
                frozen={data.frozen}
                onSaved={reload}
              />
            ))
          )}
        </div>
      ) : (
        <RankingsPanel
          slug={slug}
          entries={data.entries}
          savedRankings={data.my_rankings}
          frozen={data.frozen}
          onSaved={reload}
        />
      )}
    </div>
  );
}
