// The console's switches for what players can add to a game: its discussion board (src/community.js), clips they record
// (src/clips.js) and levels they make and share (src/levels.js). The game's page shows these and lets the creator
// moderate them; switching them on and off lives here, with the rest of the game's settings.
import { useState } from 'react';
import { api, Link, t, useAct } from './lib';
import { Card, Switch } from './ui';
import { SkLines } from './ui/skeleton';

export interface PlayerFeatures { board: boolean; clips: boolean; levels: boolean; levels_supported: boolean }

export const PlayerFeaturesCardSkeleton = () => (
  <Card title={t('Player features', '玩家功能')} pad>
    <div className="stack" aria-hidden="true">
      {[t('Discussion board', '讨论区'), t('Clips', '精彩片段')].map((title) => (
        <div key={title} className="row" style={{ alignItems: 'flex-start', gap: 12 }}>
          <Switch disabled />
          <span className="stack s grow"><b>{title}</b><span className="mute fs-sm"><SkLines lines={2} w="92%" last="68%" /></span></span>
        </div>
      ))}
    </div>
  </Card>
);

export function PlayerFeaturesCard({ slug, live, initial }: { slug: string; live: boolean; initial: PlayerFeatures }) {
  const { busy, act } = useAct(), [f, setF] = useState(initial);
  const base = `/games/${encodeURIComponent(slug)}`;
  const set = (k: 'board' | 'clips' | 'levels', on: boolean) => act(k, async () => {
    await api(`${base}/${k}`, { method: 'PUT', body: { on } });
    setF((x) => ({ ...x, [k]: on }));
  }, on ? t('Switched on.', '已开启。') : t('Switched off.', '已关闭。'));
  const rows: { k: 'board' | 'clips' | 'levels'; title: string; on: string; off: string; hidden?: boolean }[] = [
    { k: 'board', title: t('Discussion board', '讨论区'), on: t('Players ask questions, share tips and talk with you on the game\'s page.', '玩家可以在游戏页面提问、分享技巧并与你交流。'), off: t('The board is hidden from players. Its threads stay and come back when you switch it on.', '讨论区对玩家隐藏。帖子会保留，重新开启后恢复显示。') },
    { k: 'clips', title: t('Clips', '精彩片段'), on: t('Players can record short clips of the game and share them.', '玩家可以录制游戏的短片段并分享。'), off: t('Players cannot record this game. Clips already saved stay until you hide them.', '玩家无法录制这款游戏。已保存的片段会保留，直到你隐藏它们。') },
    { k: 'levels', title: t('Shared levels', '玩家关卡'), hidden: !f.levels_supported, on: t('Players can share levels they made in the game, rate them and play each other\'s.', '玩家可以分享在游戏中制作的关卡、为其评分并游玩他人的关卡。'), off: t('Sharing is off: players cannot share new levels. Levels already shared stay until you hide them.', '分享已关闭：玩家无法分享新关卡。已分享的关卡会保留，直到你隐藏它们。') },
  ];
  return (
    <Card title={t('Player features', '玩家功能')} pad>
      <div className="stack">
        {rows.filter((r) => !r.hidden).map((r) => (
          <label key={r.k} className="row" style={{ alignItems: 'flex-start', gap: 12 }}>
            <Switch checked={f[r.k]} disabled={busy === r.k} onChange={(e) => void set(r.k, e.target.checked)} />
            <span className="stack s"><b>{r.title}</b><span className="mute fs-sm">{f[r.k] ? r.on : r.off}</span></span>
          </label>
        ))}
        {!f.levels_supported && <p className="dim fs-sm">{t('Shared levels appear here once the live version declares "levels" in gcp.json.', '当上线版本在 gcp.json 中声明 "levels" 后，玩家关卡会出现在这里。')}</p>}
        {live && <p className="dim fs-sm"><Link to={`/g/${encodeURIComponent(slug)}`}>{t('Moderate threads, clips and levels on the game\'s page', '在游戏页面管理帖子、片段和关卡')}</Link></p>}
      </div>
    </Card>
  );
}
