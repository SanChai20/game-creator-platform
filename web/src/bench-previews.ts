// The creator's games as the Workbench page watches them (pages/Bench.tsx). Apart from bench-preview.tsx, which brings the
// player with it and loads only when a preview opens.
import { useEffect, useRef, useState } from 'react';
import { api } from './lib';
import { newerPreview, previewVersions, type PvProject } from './bench-games';

const POLL_MS = 8000, IDLE_POLL_MS = 20_000;
export interface PreviewGames { list: PvProject[] | null; failed: string; newest: { id: string; version: number } | null }

/** The creator's games, read every few seconds (less often while the pane is closed), so a preview the agent deploys shows
    by itself. `newest` is the game that got a newer preview since the page opened, with its version. */
export function usePreviewGames(open: boolean): PreviewGames {
  const [list, setList] = useState<PvProject[] | null>(null), [failed, setFailed] = useState('');
  const [newest, setNewest] = useState<{ id: string; version: number } | null>(null), before = useRef<Record<string, number> | null>(null);
  useEffect(() => {
    let live = true;
    const load = () => api<{ projects: PvProject[] }>('/console/projects?per_page=100&sort=updated')
      .then((r) => {
        if (!live) return;
        const newer = before.current ? newerPreview(before.current, r.projects) : null;
        before.current = previewVersions(r.projects);
        setList(r.projects); setFailed('');
        if (newer) setNewest({ id: newer.id, version: newer.preview_version! });
      })
      .catch((e) => { if (live) setFailed(String(e?.message || e)); });
    void load();
    const i = setInterval(() => { if (document.visibilityState === 'visible') void load(); }, open ? POLL_MS : IDLE_POLL_MS);
    return () => { live = false; clearInterval(i); };
  }, [open]);
  return { list, failed, newest };
}
