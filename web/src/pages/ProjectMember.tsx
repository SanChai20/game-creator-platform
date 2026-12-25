// A project's overview for a member (/console/p/:id when the caller is not the owner). It shows only what their access
// opens (src/collab-core.ts NEEDS): versions with development read, plays and errors with data read, sales with
// finance read. The server leaves the rest out of the response.
import { ago, dateTime, gbp, num, t } from '../lib';
import { Badge, Button, Icon, Stat, StatusBadge, Table } from '../ui';
import { ProjectIdentity } from './ProjectIdentity';
import { AccessBadge, accessSummary, seesLine, type AccessView } from './TeamAccess';
import { versionNumber } from '../ux-helpers';

export function MemberOverview({ id, data }: { id: string; data: any }) {
  const p = data.project, access: AccessView = data.access;
  const daily: any[] = data.daily || [];
  const sum = (k: string) => daily.reduce((a, r) => a + (r[k] || 0), 0);
  return (
    <div className="ap-flow">
      <div className="ap-head">
        <ProjectIdentity
          project={p}
          badge={<><StatusBadge status={p.status} /><AccessBadge kind={access.kind} /></>}
          subtitle={`${t('Owned by {name}', '所有者：{name}', { name: data.owner || '' })} · ${p.live_version ? `v${p.live_version}` : t('not published', '未发布')}`}
        />
        <div className="acts">
          {p.status === 'live' && p.slug && <Button to={`/g/${p.slug}`}><Icon kind="eye" />{t('Store page', '商店页面')}</Button>}
          {access.can.dev_read && <Button to={`/console/p/${id}/dev`} variant="primary"><Icon kind="code" />{t('Development', '开发')}</Button>}
        </div>
      </div>

      <section className="ap-panel">
        <header><h3>{t('Your access', '你的权限')}</h3><span className="hc-spacer" /><Button size="sm" to={`/console/p/${id}/team`}>{t('Team', '团队')}</Button></header>
        <p>{accessSummary(access.kind, access.perms)}</p>
        <p className="hc-mute">{seesLine(access.kind, access.perms)}</p>
        <p className="hc-small hc-mute">{t('Sales income goes to the project\'s owner; the platform does not pay members. You can leave the project at any time on the Team page.', '销售收入归项目所有者，平台不向成员付款。你可以随时在「团队」页退出项目。')}</p>
      </section>

      {(data.daily || data.sales) && (
        <div className="ap-stats">
          {data.daily && <Stat label={t('Plays, 30 days', '近 30 天游玩')} value={num(sum('plays'))} sub={`${num(Math.round(sum('seconds') / 60))} ${t('minutes played', '分钟游玩时长')}`} />}
          {data.daily && <Stat label={t('Playing now', '正在游玩')} value={num(data.online?.online?.live ?? 0)} />}
          {data.sales && <Stat label={t('Game sales', '游戏销量')} value={num(data.sales.n)} sub={`${gbp(data.sales.gross)} ${t('paid by players', '玩家支付')}`} />}
        </div>
      )}

      {data.versions && (
        <section className="ap-sec">
          <header><h2>{t('Versions', '版本')}</h2></header>
          {data.versions.length ? (
            <Table dense className="hc-table-cards">
              <thead><tr><th>{t('Version', '版本')}</th><th>{t('Status', '状态')}</th><th>{t('Note', '说明')}</th><th className="n">{t('Created', '创建时间')}</th></tr></thead>
              <tbody>{data.versions.map((v: any, idx: number) => {
                const ver = versionNumber(v);
                return (
                <tr key={ver ?? idx}>
                  <td>{ver !== null ? `v${ver}` : 'v—'}{ver !== null && p.live_version === ver && <> <Badge tone="good">{t('Live', '线上')}</Badge></>}</td>
                  <td><StatusBadge status={v.status} /></td>
                  <td className="clip">{v.note || ''}</td>
                  <td className="n" title={dateTime(v.created_at)}>{ago(v.created_at)}</td>
                </tr>
                );
              })}</tbody>
            </Table>
          ) : <p className="hc-mute">{t('No versions yet.', '还没有版本。')}</p>}
        </section>
      )}

      {data.errors && data.errors.length > 0 && (
        <section className="ap-sec">
          <header><h2>{t('Recent errors', '近期错误')}</h2></header>
          <Table dense className="hc-table-cards">
            <thead><tr><th>{t('Message', '信息')}</th><th>{t('Version', '版本')}</th><th className="n">{t('Count', '次数')}</th><th className="n">{t('Last seen', '最近出现')}</th></tr></thead>
            <tbody>{data.errors.map((e: any, i: number) => (
              <tr key={i}><td className="clip">{e.message}</td><td>v{e.version}</td><td className="n">{num(e.count)}</td><td className="n">{ago(e.last_at)}</td></tr>
            ))}</tbody>
          </Table>
        </section>
      )}
    </div>
  );
}
