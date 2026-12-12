# Design system

Everything the platform's pages look like comes from this folder. Pages compose these pieces and do not set their own colours, sizes or spacing.

| File | What it holds |
| --- | --- |
| `tokens.ts` | Colours for both themes, chart series colours, fonts, type scale, spacing, radii, shadows, motion, layout widths, z-index. Emitted as CSS custom properties (`TOKENS_CSS`). The web app injects it at start-up and the Worker inlines it into the server-rendered consent page, so both always match. |
| `ui.css` | Base styles and every component's styles, using only `var(--…)` tokens. |
| `components.tsx` | The React components. |
| `theme.ts` | Day and night: follows the system until the visitor picks one (`gcp.theme` in local storage), applied as `data-theme` on `<html>`. |
| `icons.tsx`, `count.tsx` | The few line icons the shell uses, and `CountUp` for figures. |
| `fx/` | The one rendered scene (`CelScene`) and the rules for when it may run. |
| `../app.css` | The shell (top bar, phone tab bar, footer) and the pages outside the store. |
| `../store.css` | The store: search, shelves, categories, the catalogue, the queue and the game page. |

Fonts (Hubot Sans for play-site headings; Mona Sans for text and creator headings; JetBrains Mono for code; the workbench keeps Bricolage Grotesque, Geist and Geist Mono; all OFL) are self-hosted from `web/public/fonts/`. The values themselves live in `tokens.ts`: when this file and the tokens disagree, the tokens win. Chinese, Japanese and Korean text falls back to the system CJK fonts.

## The look

Quiet and neutral, like a modern dashboard. Pages sit on **paper**; everything boxed sits on a fill one step lighter, with soft corners and no edge line. Each site's paper, surface and accent come from its theme in `tokens.ts` (the creator site: paper `#f3f4f6` / night `#121316`, surface `#ffffff` / `#1b1c20`, indigo accent). **Ink** (`.ink`) blocks are the dark art blocks (the hero, the lead) and look the same in both themes. **Flare** (`--accent`) is kept for links that matter, live things and the brand; status colours (good, bad, warn, info) mean state, never decoration. Page headings and the hero art keep the display face and their cut shapes; nothing else slants (`--skew` is `0deg`).

Reuse these shared pieces instead of drawing a box, a button or a label in a page stylesheet. A page rule adds layout and spacing only.

- **Surfaces** (`ui.css`, "surfaces"). Every boxed thing is one of four, added as a class next to the page's own class:
  - `.surface`: a card or panel on the page (`Card`, `Stat` and `Notice` use the same values). Radius `--r-card` (16px on the creator site), `var(--surface)` fill, no border, no shadow. A link or button surface lightens to `--rise` on hover.
  - `.surface-sub`: a box inside a surface (an option, a sign-in method, a nested list): a faint neutral step (`rgb(var(--text-rgb) / .045)`).
  - `.surface-float`: a menu, popover or search result list above the page (`.pop` is one): the raised fill and `--shadow-3`.
  - `.surface-side`: a panel or sheet that slides in from an edge: the surface fill and `--shadow-3`, no edge line.
- **Pills.** `Button` (`.btn`), `.chip`, `Segmented` (`.seg`), `.tool-btn`, page steps and the store's place and tab rows are neutral pills (`--pill-fill`, `--pill-hover`). The primary button is filled in the text colour with `--on-text` on it (it flips correctly inside `.ink`); danger is a soft red pill. The current item in a segmented control is a stronger neutral plate (`rgb(var(--text-rgb) / .15)`); a current chip or nav plate is filled in the text colour.
- **Type roles** (`ui.css`, "shared type"). A small muted label over a value; a panel title (text face, 600, sentence case); a nav place; a small tag. Add a selector to the role's list rather than setting a face, case and tracking in a page rule. Figures (`Stat`) are large in the text face, not heavy display type.
- **Labels.** `Badge`, `StatusBadge`, `.gtag`, `.trial-tag`, `.ltag`, `.price` and the rest are round pills with a tinted fill (`--pl`); colour means state. Labels over a picture (`.ovl`, `.live-pill`, `.art-trial`, `.mature-tag`, `.stage-badge`) are a dark pill. `.stick` ("Featured") is the one solid fill.
- **Callouts.** `Notice` is a neutral surface with a round icon in its tone; `.seal`, `.glance-warn` and `.mature-note` are a soft rounded wash of their tone (`--nt`). No bars on any side (see `tests/no-accent-bars.mjs`).
- **Data.** Tables have a plain muted head row and 1px neutral dividers; share bars are thin rounded lines.

Motion is small: a fill lightens on hover, a pill presses. Keep pages short: details belong on `/docs`.

## Effects (`fx/`)

One effect: `CelScene`, a dusk landscape drawn by a WebGL 2 fragment shader in flat bands with a halftone sun and rim-lit ridges. It only appears inside large ink blocks (the creators lead, the home page pitch, sign-in, not found), never behind or beside content. Underneath it is the same picture painted in CSS (`.scene` in `ui.css`), which is what shows until the canvas is ready and whenever it is not used.

Tiers (`fx/gl.ts`): **live** (WebGL 2: the shader animates slowly), **still** (reduced motion, Save-Data: one frame), **off** (the footer's Effects switch, no WebGL 2, or a failure, which is remembered for the session: the CSS painting). The page never depends on the canvas.

## Loading (`skeleton.tsx`, `../skeletons.tsx`)

Nothing that waits on the network shows a spinner, and nothing jumps when the data lands: every skeleton is the loaded page with only the data missing. `skeleton.tsx` has the pieces, inside a `Skeleton` frame that announces "Loading" once. The rules:

- **Build it from the page's own markup.** Each page exports its skeleton next to itself (`HomeSkeleton`, `GameSkeleton`, `ProjectSkeleton`, …) and builds it from the same components and classes (`PageHeader`, `Card`, `Stat`, `ListRow`, `Table`, the page's layout classes). Pull a static part out (`QueueHead`, `GAMES_ASIDE`) rather than copy it, so the two cannot drift.
- **Only the data is a placeholder.** Headings, labels, column names, tab names, help text and buttons that do not depend on the data are drawn as the real thing. Text on its way is an `SkT` placed inside the element that will hold it (an `h1`, a `dt`, a `td`), so it is exactly one line of that element's type at every width; `SkLines`/`SkText` for paragraphs, `SkBtn` for a button, `SkTable` (with the real column names) for a table, `SkShare`, `SkBars` for charts. Do not size text with fixed heights. Inside a box that shrinks to fit its content, give `SkT` a width in px, not %.
- **The same counts.** A grid shows as many placeholders as the page shows on its first page (or the known total, if smaller), so the footer does not move.
- **A part that loads on its own carries its own outline**, the same card with its title (feedback queue, cover, a card's table), instead of rendering nothing and then pushing the page down.
- **Before the app has its session**, `RouteSkeleton` (`../route-skeleton.tsx`) draws the outline for a path under the real `Nav` (drawn `pending`, from the last visit's shape kept in `gcp.shell`) and the real area bar. Its branches are the pages' own skeletons, or the page itself drawn with `pending` (no requests) where the page needs no app state (`Browse`, `Categories`, `Category`, `CreatorStore`). A skeleton used there must not call `useApp`.

A new page that loads data returns its skeleton while `loading && !data`, and adds its branch to `RouteSkeleton`. With reduced motion the sheen stands still.

## The store (`../store.tsx`, `../store.css`)

The store is laid out for a catalogue of tens of thousands of games across many categories, with Steam's structure as the reference and a look of its own.

- **Identity.** A night arcade. Games sit in notched cartridges (two corners cut). Every category wears its own colour (`--h` from `genreHue(tag)`). Titles use the wide brand face (`--font-brand`, Oxanium). Sections are numbered like levels (`SectionHead`).
- **Navigation.** `StoreBar` sits under the top bar on every store page. It holds the Categories mega menu, the main lists, the discovery queue and instant search (`/` focuses it).
- **Front page.** One request, `/api/home`, returns everything the page shows:
  - `Stats`
  - `Spotlight`: the featured carousel, which holds still under reduced motion
  - `Since`: "Jump back in" and "new since your last visit"
  - `Cartridges`: categories
  - `TabbedLists`: rows with a preview of the game in focus
  - `Shelf`: sideways rows
  - `QueueBand`
- **Categories.** `/categories` lists every genre, as cartridges and then A to Z (`/api/categories`). Each genre has its own page at `/c/:tag` (`/api/categories/:tag`, which gives its numbers and related genres), followed by its full catalogue.
- **Catalogue.** `Catalogue` (in `pages/Browse.tsx`) powers `/browse` and every category page:
  - A filter sidebar: several genres at once (`tag=a,b`), price (`free`, `under5`, `paid`) and minimum rating (`rating=4`). It becomes a drawer on phones.
  - Sort, and a grid or list view (`GameRow`).
  - Numbered pages (`Pager`, 30 a page).
  - Every choice is kept in the address.
- **Discovery queue.** `/queue` shows games this browser has not opened yet, one at a time (`seenGames`, `markSeen`).
- **Game pages.**
  - A media area and a capsule.
  - The buy box.
  - About, controls and reviews.
  - A figure strip.
  - Shelves for "More from this creator" (`/api/games?by=`) and "More like this".
- **Long lists elsewhere.** The console's game list and the admin lists are searchable and paged too.

`verdict(g)` turns a rating into a word: Adored, Loved, Liked, Mixed or Rough. `rarity(g)` (Common to Legendary) gives each card its edge colour (`--rc`).

Return visits are kept in this browser only. `lastVisit()`, `recentPlays()` and `rememberPlay()` record when it was last here and which games it played.

## Tokens

CSS names are the TypeScript keys in kebab case: `color.accentWash` is `var(--accent-wash)`, `space[4]` is `var(--sp-4)`, `size['3xl']` is `var(--fs-3xl)`, `radius.lg` is `var(--r-lg)`. Each colour also has an `-rgb` form for use at any opacity: `rgb(var(--accent-rgb) / .3)`.

For charts, import `chart` from `ui/tokens`: `chart.series` is the ordered series palette, plus `grid`, `axis`, `label` and `empty`.

## Components

Import from `web/src/ui` (`import { Card, Stat } from '../ui'`).

- **Actions:** `Button` (`variant` primary · secondary · ghost · danger, `size` sm · md · lg, `to` for an app link, `href` for a plain link, `block`), `PlayButton`.
- **Layout:** `PageHeader` (eyebrow or `back`, title, `badge`, `sub`, `actions`), `Section`, `Card` (`title`, `aside`, `actions`, `pad`, `tone="accent"`), `ListRow`, `Tabs`.
- **Data:** `StatGrid` + `Stat` (`tone="accent"`, `to`), `CountUp`, `KeyValue`, `Table` (use `className="n"` on numeric cells), `Bars`, `ChartBlock`, `CheckRow`.
- **Labels:** `Badge` (`tone` good · bad · accent · info · neutral, `dot`), `StatusBadge`, `Eyebrow`, `Chip`.
- **Feedback:** `Notice` (`tone`, `title`, `actions`), `EmptyState`, `Spinner`, `Modal`, `Code` (with copy).
- **Forms:** `Field`, `Input` (`mono`), `Select`, `Textarea`, `Switch`, `SearchInput`, `Segmented`.
- **Lists:** `Steps`, `Ticks`.

A new console view (for example an analytics dashboard) is typically `PageHeader` + `Tabs` + `StatGrid` of `Stat` + `Card`s holding `ChartBlock`/`Bars` and `Table`.
