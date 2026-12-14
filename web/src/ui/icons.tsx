// HearthCade 2027 · Key Colour 24×24 icon set (preserving legacy IconKind aliases).
import type { ReactNode } from 'react';

export type IconKind =
  // Legacy names (kept for 100% compatibility across all pages & Workbench)
  | 'store' | 'grid' | 'spark' | 'user' | 'sun' | 'moon' | 'book' | 'desk'
  | 'list' | 'shelf' | 'shield' | 'pad' | 'wand' | 'link' | 'code' | 'ship'
  // Key Colour full 24x24 icon set
  | 'search' | 'home' | 'play' | 'plus' | 'heart' | 'more' | 'chev' | 'arrow'
  | 'ext' | 'filter' | 'bell' | 'coin' | 'check' | 'x' | 'rocket' | 'users'
  | 'flag' | 'gear' | 'chart' | 'file' | 'folder' | 'send' | 'refresh' | 'phone'
  | 'tv' | 'gift' | 'film' | 'ticket' | 'download' | 'lock' | 'star' | 'thumb'
  | 'thumbDown' | 'chat' | 'menu' | 'trophy' | 'key' | 'copy' | 'globe' | 'expand'
  | 'pause' | 'share' | 'cal' | 'volume' | 'logout' | 'bolt' | 'eye' | 'tag' | 'puzzle' | 'plug' | 'ask' | 'history' | 'trash' | 'stop' | 'inbox' | 'sidebar';

const HOME = <path d="M4 10.5 12 4l8 6.5V20h-5v-6H9v6H4z" />;

const PATHS: Record<IconKind, ReactNode> = {
  store: HOME,
  home: HOME,
  search: <><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></>,
  sun: <><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></>,
  moon: <path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z" />,
  grid: <><rect x="4" y="4" width="7" height="7" rx="1.5" /><rect x="13" y="4" width="7" height="7" rx="1.5" /><rect x="4" y="13" width="7" height="7" rx="1.5" /><rect x="13" y="13" width="7" height="7" rx="1.5" /></>,
  shelf: <path d="M5 4v16M10 4v16M15 5l4 14.5M3 20h18" />,
  user: <><circle cx="12" cy="8" r="4" /><path d="M4 21a8 8 0 0 1 16 0" /></>,
  play: <path fill="currentColor" stroke="none" d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5Z" />,
  plus: <path d="M12 5v14M5 12h14" />,
  heart: <path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10Z" />,
  more: <g fill="currentColor" stroke="none"><circle cx="5" cy="12" r="2" /><circle cx="12" cy="12" r="2" /><circle cx="19" cy="12" r="2" /></g>,
  chev: <path d="m6 9 6 6 6-6" />,
  arrow: <path d="M5 12h14M13 6l6 6-6 6" />,
  ext: <path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />,
  filter: <path d="M4 6h16M7 12h10M10 18h4" />,
  bell: <path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4zM10 21h4" />,
  wand: <path d="m4 20 11-11M14 4v3M19 9h-3M17.5 5.5l-2 2M8 4l.7 1.6L10 6l-1.3.4L8 8l-.7-1.6L6 6l1.3-.4z" />,
  desk: <><rect x="3" y="4" width="18" height="12" rx="2" /><path d="M8 20h8M12 16v4" /></>,
  book: <path d="M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2zM4 21V5" />,
  coin: <><circle cx="12" cy="12" r="8" /><path d="M12 8v8M9.5 10h4a1.5 1.5 0 0 1 0 3h-3a1.5 1.5 0 0 0 0 3h4" /></>,
  check: <path d="m5 12.5 4.5 4.5L19 7.5" strokeWidth="2.4" />,
  x: <path d="M6 6l12 12M18 6 6 18" />,
  rocket: <path d="M12 15l-3-3c1.5-5 5-8 10-8 0 5-3 8.5-8 10zM9 12H5l2-3h4M12 15v4l3-2v-4" />,
  users: <><circle cx="9" cy="8" r="3.5" /><path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 4.5a3.5 3.5 0 0 1 0 7M18 14a6.5 6.5 0 0 1 3.5 6" /></>,
  flag: <path d="M5 21V4h11l-2 4 2 4H5" />,
  gear: <><circle cx="12" cy="12" r="3" /><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M5.3 18.7l2.1-2.1M16.6 7.4l2.1-2.1" /></>,
  chart: <path d="M4 20V4M4 20h16M8 16v-4M12 16V8M16 16v-6" />,
  file: <path d="M6 3h8l4 4v14H6zM14 3v4h4" />,
  folder: <path d="M3 6a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z" />,
  send: <path d="M4 12 20 4l-4 16-4-7z" />,
  refresh: <path d="M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6" />,
  shield: <path d="M12 3 5 6v5c0 5 3 8 7 10 4-2 7-5 7-10V6z" />,
  phone: <><rect x="7" y="3" width="10" height="18" rx="2" /><path d="M11 18h2" /></>,
  spark: <path d="M12 3l2.2 6.8L21 12l-6.8 2.2L12 21l-2.2-6.8L3 12l6.8-2.2z" />,
  tv: <><rect x="3" y="5" width="18" height="12" rx="2" /><path d="M8 21h8" /></>,
  gift: <><rect x="4" y="9" width="16" height="11" rx="1.5" /><path d="M3 9h18M12 9v11M12 9c-2-4-6-4-6-1.5S10 9 12 9c2 0 6 1 6-1.5S14 5 12 9z" /></>,
  film: <><rect x="4" y="3" width="16" height="18" rx="2" /><path d="M8 3v18M16 3v18M4 8h4M4 16h4M16 8h4M16 16h4" /></>,
  ticket: <><path d="M3 8a1 1 0 0 1 1-1h16a1 1 0 0 1 1 1v2a2 2 0 0 0 0 4v2a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-2a2 2 0 0 0 0-4z" /><path d="M14 7v10" strokeDasharray="2 2" /></>,
  download: <path d="M12 4v11M7 10l5 5 5-5M5 20h14" />,
  lock: <><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></>,
  star: <path fill="currentColor" stroke="none" d="m12 3 2.7 5.6 6.1.8-4.5 4.2 1.1 6L12 16.8 6.6 19.6l1.1-6L3.2 9.4l6.1-.8z" />,
  thumb: <path d="M7 11v9H4v-9zM7 11l4-8a2 2 0 0 1 2 2v4h5.5a2 2 0 0 1 2 2.3l-1.2 7A2 2 0 0 1 17.3 20H7" />,
  thumbDown: <path d="M17 13V4h3v9zM17 13l-4 8a2 2 0 0 1-2-2v-4H5.5a2 2 0 0 1-2-2.3l1.2-7A2 2 0 0 1 6.7 4H17" />,
  chat: <path d="M4 5h16v11H9l-5 4z" />,
  inbox: <><path d="M5.6 5h12.8L21 13v6H3v-6z" /><path d="M3 13h5l1.5 2.5h5L16 13h5" /></>,
  // a speech bubble with a question mark: "ask me" (the creator assistant)
  ask: <><path d="M12 3.5c4.7 0 8.5 3.3 8.5 7.5s-3.8 7.5-8.5 7.5c-1 0-2-.15-2.9-.43L4.5 20l1.2-3.8C4.3 14.8 3.5 13 3.5 11c0-4.2 3.8-7.5 8.5-7.5Z" /><path d="M10 9.2a2.1 2.1 0 1 1 3 1.9c-.6.3-1 .8-1 1.5v.4" /><circle cx="12" cy="15.4" r=".4" fill="currentColor" /></>,
  history: <><path d="M3.5 12a8.5 8.5 0 1 0 2.5-6" /><path d="M3.5 4v4.5H8M12 7.5V12l3 2" /></>,
  trash: <path d="M4 7h16M9.5 7V4.5h5V7M6.5 7l1 13h9l1-13M10 11v5M14 11v5" />,
  stop: <rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none" />,
  menu: <path d="M4 7h16M4 12h16M4 17h10" />,
  // a window with its left column marked off: show or hide a sidebar
  sidebar: <><rect x="3.5" y="4.5" width="17" height="15" rx="2.5" /><path d="M9.5 4.5v15" /></>,
  trophy: <path d="M7 4h10v5a5 5 0 0 1-10 0zM7 6H4a3 3 0 0 0 3 4M17 6h3a3 3 0 0 1-3 4M9 20h6M12 14v6" />,
  key: <><circle cx="8" cy="15" r="4" /><path d="m11 12 9-9M16 7l3 3" /></>,
  copy: <><rect x="8" y="8" width="12" height="12" rx="2" /><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3" /></>,
  globe: <><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3c3 3.5 3 14.5 0 18M12 3c-3 3.5-3 14.5 0 18" /></>,
  expand: <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />,
  pause: <g fill="currentColor" stroke="none"><rect x="6" y="5" width="4" height="14" rx="1.5" /><rect x="14" y="5" width="4" height="14" rx="1.5" /></g>,
  share: <path d="M12 4v12M7 9l5-5 5 5M5 14v5a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-5" />,
  list: <path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01" />,
  cal: <><rect x="4" y="5" width="16" height="16" rx="2" /><path d="M4 10h16M9 3v4M15 3v4" /></>,
  volume: <path d="M4 9h4l5-4v14l-5-4H4zM17 9a4 4 0 0 1 0 6" />,
  logout: <path d="M15 4h4v16h-4M10 8l-4 4 4 4M6 12h10" />,
  code: <path d="m8 7-5 5 5 5M16 7l5 5-5 5" />,
  bolt: <path d="M13 3 5 14h6l-1 7 8-11h-6z" />,
  eye: <><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" /></>,
  tag: <><path d="M3 12V4h8l10 10-8 8z" /><circle cx="7.5" cy="8.5" r="1.5" /></>,
  pad: <><path d="M7 7h10a4 4 0 0 1 3.9 3.3l.9 5.2a2.2 2.2 0 0 1-3.7 2L15.8 15H8.2l-2.3 2.5a2.2 2.2 0 0 1-3.7-2l.9-5.2A4 4 0 0 1 7 7Z" /><path d="M7.5 10v3M6 11.5h3" /><circle cx="15.5" cy="10.5" r=".8" fill="currentColor" stroke="none" /><circle cx="17.2" cy="12.3" r=".8" fill="currentColor" stroke="none" /></>,
  link: <><path d="M10 14a3.8 3.8 0 0 0 5.4 0l3-3a3.8 3.8 0 0 0-5.4-5.4L11.5 7" /><path d="M14 10a3.8 3.8 0 0 0-5.4 0l-3 3a3.8 3.8 0 0 0 5.4 5.4l1.5-1.4" /></>,
  ship: <path d="M7 17 17 7M9 7h8v8" />,
  plug: <path d="M9 3v5M15 3v5M7 8h10v3a5 5 0 0 1-10 0zM12 16v5" />,
  puzzle: <path d="M5 8h3.5a2 2 0 1 1 4 0H16v3.5a2 2 0 1 1 0 4V19h-3.5a2 2 0 1 0-4 0H5v-3.5a2 2 0 1 0 0-4z" />,
};

export const Icon = ({ kind, className, size }: { kind: IconKind; className?: string; size?: number }) => (
  <svg
    className={className ? `ico ${className}` : 'ico'}
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    focusable="false"
  >
    {PATHS[kind]}
  </svg>
);
