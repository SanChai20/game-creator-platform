// Which game the Workbench's preview shows (bench-preview.tsx, pages/Bench.tsx), apart from the page so it is tested alone.

export interface PvProject { id: string; title: string; slug: string; preview_version: number | null; updated_at: number }

/** Every game's preview version, by game. */
export const previewVersions = (list: PvProject[]): Record<string, number> =>
  Object.fromEntries(list.filter((p) => p.preview_version).map((p) => [p.id, p.preview_version!]));

/** The game that got a newer preview (or its first) since `was` was read, the most recently changed one first; null when
    none did. A game merely touched (an upload starting, a setting saved) is not one. */
export const newerPreview = (was: Record<string, number>, list: PvProject[]): PvProject | null =>
  list.find((p) => p.preview_version && (was[p.id] ?? 0) < p.preview_version) ?? null;

/** The game to show: the one picked here, else the one an agent last deployed, else the one shown first. */
export const shownGame = (games: PvProject[], pick: string, deployed: string, first: string): PvProject | null =>
  games.find((p) => p.id === pick) || games.find((p) => p.id === deployed) || games.find((p) => p.id === first) || games[0] || null;
