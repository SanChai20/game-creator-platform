---
name: HearthCade
description: Tactile Cartridge & Hearth Press visual system for the Play instant browser arcade and Creator AI studio.
colors:
  paper-day: "#f4f5f2"
  surface-day: "#ffffff"
  sunk-day: "#e9ece6"
  ink-day: "#111419"
  text-day: "#12151a"
  text-secondary-day: "#4a515c"
  text-muted-day: "#626b78"
  paper-night: "#0e1116"
  surface-night: "#161b23"
  sunk-night: "#090c10"
  rise-night: "#1e2530"
  text-night: "#f2f5f8"
  text-secondary-night: "#b0b9c6"
  text-muted-night: "#838e9e"
  hearth-vermilion: "#d83814"
  hearth-vermilion-text: "#bf2e0e"
  hearth-vermilion-night: "#dc3b17"
  studio-teal: "#0b6e68"
  studio-teal-night: "#0f7e77"
  admin-amber: "#b45309"
  status-good: "#0f7a52"
  status-bad: "#c8281e"
  status-warn: "#a8550a"
  status-info: "#1d5ea8"
typography:
  display:
    fontFamily: "Bricolage Grotesque, ui-sans-serif, system-ui, sans-serif"
    fontSize: "clamp(36px, 4.6vw, 64px)"
    fontWeight: 800
    lineHeight: 1.04
    letterSpacing: "-0.02em"
  headline:
    fontFamily: "Bricolage Grotesque, ui-sans-serif, system-ui, sans-serif"
    fontSize: "clamp(24px, 2.4vw, 32px)"
    fontWeight: 800
    lineHeight: 1.08
    letterSpacing: "-0.015em"
  title:
    fontFamily: "Geist, ui-sans-serif, system-ui, sans-serif"
    fontSize: "17px"
    fontWeight: 700
    lineHeight: 1.2
    letterSpacing: "-0.01em"
  body:
    fontFamily: "Geist, ui-sans-serif, system-ui, sans-serif"
    fontSize: "15px"
    fontWeight: 400
    lineHeight: 1.55
    letterSpacing: "normal"
  label:
    fontFamily: "Geist Mono, ui-monospace, SF Mono, monospace"
    fontSize: "12.5px"
    fontWeight: 600
    lineHeight: 1.3
    letterSpacing: "0.01em"
rounded:
  xs: "6px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  card: "18px"
  stage: "24px"
  pill: "999px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "16px"
  lg: "24px"
  xl: "40px"
  gutter: "max(clamp(16px, 4vw, 48px), env(safe-area-inset-left, 0px), env(safe-area-inset-right, 0px))"
components:
  button-primary:
    backgroundColor: "{colors.hearth-vermilion}"
    textColor: "#ffffff"
    rounded: "{rounded.pill}"
    height: "44px"
    padding: "0 24px"
  button-primary-lg:
    backgroundColor: "{colors.hearth-vermilion}"
    textColor: "#ffffff"
    rounded: "{rounded.pill}"
    height: "52px"
    padding: "0 30px"
  surface-card:
    backgroundColor: "{colors.surface-day}"
    rounded: "{rounded.card}"
    padding: "26px"
---

# Design System: HearthCade

## Overview

**Creative North Star: "Tactile Cartridge & Hearth Press"**

HearthCade pairs kinetic browser arcade energy on `hearthcade.com` with calm, hardware-grade studio precision on `creator.hearthcade.com`. Surfaces sit in machined Mineral Alabaster (`#f4f5f2`) by day and Obsidian Console Deck (`#0e1116`) by night, with full-bleed `16:10` game artwork framed against deep `.ink` dark stages and separated by quiet 1px hairlines.

**Key Characteristics:**
- Tactile pill controls with physical `:active` press scale (`0.97`, `150ms cubic-bezier(0.23, 1, 0.32, 1)`).
- Strict origin awareness: Play owns Hearth Vermilion, Creator owns Deep Studio Teal, and Admin owns Amber.
- Single-layer surface elevation: resting cards use a crisp 1px border without drop shadows; shadows are reserved strictly for floating popovers, modals, and toasts.

## Colors

Contrast is verified across both themes (`>= 4.5:1` for body copy and white-on-accent buttons, `>= 3:1` for display text and UI controls). Night theme surfaces step up explicitly (`#0e1116` → `#161b23` → `#1e2530`) rather than mechanically inverting Day values.

### Primary
- **Hearth Vermilion** (`#d83814` Day / `#dc3b17` Night, text `#bf2e0e` Day / `#ff7a59` Night): Play primary CTAs, live telemetry pulse, rank numbers, and active filters.
- **Deep Studio Teal** (`#0b6e68` Day / `#0f7e77` Night, text `#09635e` Day / `#3ad6c9` Night): Creator Studio primary CTAs, workflow step badges (`01`–`04`), Console links, and analytics series.

### Secondary
- **Admin Amber** (`#b45309` Day / `#d97706` Night): Operations console actions and admin status signifiers.
- **Obsidian Stage Ink** (`#111419` Day / `#080a0e` Night): Persistent dark container for featured game spotlight banners, CLI snippets, 404 stage art, and footer band.

### Neutral
- **Mineral Alabaster / Console Obsidian** (`#f4f5f2` Day / `#0e1116` Night): Primary page canvas.
- **Surface / Sunk / Rise** (`#ffffff`, `#e9ece6`, `#ffffff` Day; `#161b23`, `#090c10`, `#1e2530` Night): Structured tonal hierarchy for cards, segmented tracks, recessed metric bands, and floating popovers.
- **Machined Hairline (`--line`)**: Subtle structural dividers (`8.5%` ink opacity in Day, `9%` light ink opacity in Night).

### Named Rules
**The One-Voice Origin Rule.** Play uses Hearth Vermilion and Creator uses Deep Studio Teal exclusively for primary interactive intent—never mixed symmetrically on the same primary screen.
**The Zero-Stripe Rule.** Colored `border-left` / `border-right` accent bars (> 1px) and pseudo-element stripes are prohibited across the entire codebase (`tests/no-accent-bars.mjs`).
**The Zero-Violet Rule.** Violet/purple/lavender tones are excluded from palette tokens (`tokens.ts`), keeping all secondary category tints within cobalt slate and mineral primaries.

## Typography

**Display Font:** `Bricolage Grotesque` (weights 200–800, stretch 75%–100%) paired with regional CJK system stacks (`PingFang SC/TC`, `Hiragino Sans`, `Apple SD Gothic Neo`).
**Body Font:** `Geist` (`15px`, line-height `1.55`) with automatic regional CJK fallbacks.
**Mono Font:** `Geist Mono` for analytics telemetry, dates, version tags (`v1`), CLI commands, and pipeline step indices (`01`–`04`).

**Character:** Compact tabular numerals and condensed uppercase display titles for store landmarks; neutral balance and zero letter-tightening on CJK headings (`:lang(zh|ja|ko)`).

### Hierarchy
- **Display** (`800`, `clamp(36px, 4.6vw, 64px)`, `line-height: 1.04`): Storefront and Creator Hero statements.
- **Headline** (`800`, `clamp(24px, 2.4vw, 32px)`, `line-height: 1.08`): Section headers (`.sh h2`, `.section-h h2`).
- **Title** (`700`, `17px`, `line-height: 1.2`): Game card titles and panel headings.
- **Body** (`400`, `15px`, `line-height: 1.55`, max-width `72ch`): Descriptions, devlogs, and documentation prose.
- **Label / Mono** (`600`, `12.5px`, tabular numerals): Stats labels, table headers, badges, and version strings.

## Layout

- **Max container width:** `1320px` (`.wrap`) with safe-area-aware gutters.
- **Play Storefront (`hearthcade.com`):** Full-bleed **Obsidian Cinema Spotlight Hero** (`.spot-full > .hero-cinema.ink`) directly below the editorial opener, docking spotlight switcher dots + Pause/Play control alongside the right-aligned KPI telemetry (`kpis-dock`). Followed by light sections (`Continue playing`, `Followed Studios`, `Coming Soon` showcase, and 6-column **Visual Art Category Gallery** `.cat-tiles`), a mid-page full-bleed **Obsidian Gallery Band** (`.band-ink.ink` hosting interactive rankings, `For you`, Challenges, Jams, and Staff lists), and a light closing band (`home-quad` + Discovery Queue).
- **Creator Workspace (`creator.hearthcade.com`):** Split hero pairing the headline, CTAs, and **official tool marks** (`/icons/tools/{claude,openai,cursor,threejs,cloudflare-workers}.svg` on light `.ic-tile` chips) with the lit-ground **`CreatorStudioFrame`** (`app-frame` live Workbench stepper with Pause/Play and opaque lower-left status pill), optional signed-in Studio strip, full-bleed **Obsidian Architectural Band** (`.band-ink.ink.ch-band` hosting the pulsing **`CreatorPipelineDiagram`** + 3-column proof bar `.dg-proof`), `Start building` + **`CapabilitiesMarquee`** (hover/focus + manual Pause), and asymmetrical `Creator Store` showcase.
- **Responsive Mobile (`<= 900px`):** Fixed bottom navigation bar (`.tabbar`), top `16:10` Cinema Hero crop + 2×2 docked KPIs, 3-col / 2-col `.cat-tiles`, static stacked diagram/marquee nodes (`.dg-svg` and `.ts-marquee-rail` animations paused/hidden on mobile & reduced-motion), and bottom-sheet filter drawer.

## Elevation & Depth

HearthCade uses flat tonal layering anchored by a single 1px machined border (`--line`), reserving box-shadows strictly for floating layers above the document flow and subtle fine-pointer (`@media (hover: hover) and (pointer: fine)`) card hover feedback.

### Shadow Vocabulary
- **Fine-pointer Hover Lift:** Interactive showcase cards (`.game`, `.cat-tile`, `.tl-prev`, `.soon-main`, `.qband.surface`, `.ch-way`, `.ch-skills > .skill-card`) lift `translateY(-2px)` on fine-pointer hover while keeping rest state completely shadow-free (`--shadow-2` / subtle ambient shadow on hover only).
- **`--shadow-3` (`.surface-float`, `.pop`, `.modal`, `.toast`)**: High-clearance ambient + key shadow for account dropdowns, language menus, search popovers, custom pill selects (`PillSelect`), modals, and toast notifications.

### Named Rules
**Declare Elevation Once.** A component uses either a `1px solid var(--line)` border (cards, panels, KPI capsules, thumbnails, filter sidebars) OR a floating shadow (menus, modals, side drawers)—never both heavy shadow and heavy border simultaneously.

## Shapes

- **Stage / Spotlight radius:** `24px` (`--r-2xl`)
- **Card / Panel radius:** `18px` (`--r-card`)
- **Game Artwork / Thumbnails:** `14px` (`.game .art`, `16 / 10` crop ratio per `standards.mjs`), `16px` category tiles
- **Controls / Actions / Badges:** Full pill `999px` (`.btn`, `.chip`, `.pill-sel-btn`, `.tabs`, `.seg`, `.badge`)

## Components

### Buttons
- **Shape:** Full pill (`999px`), height `44px` (`36px` sm, `52px` lg).
- **Primary:** Solid site accent (`--accent`) with white ink (`--on-accent`) and hover darken (`--accent-lo`), zero resting shadow.
- **Press state:** `transform: scale(0.97)` over `150ms cubic-bezier(0.23, 1, 0.32, 1)`.

### PillSelect (`web/src/ui/components.tsx`)
- Replaces inconsistent OS-rendered `<select>` dropdowns on filterable views with a pill trigger button (`height: 40px`, `border: 1px solid var(--line)`) and origin-aware `.surface-float` listbox (`transform-origin: top right`, `pop-in 160ms`).

### Bars Chart (`web/src/ui/components.tsx`)
- Analytics bar series wrapped in `.bars-wrap` with a subtle 50%/100% hairline reference grid (`.bars-grid`), crisp `5px 5px 2px 2px` accent columns, high-contrast hover pill tooltip, and tabular monospace axis dates (`.bars-axis`).

### PublishReadinessCard (`web/src/pages/Console.tsx`)
- Console sidebar card evaluating the creator's latest draft/preview project against live project metadata (`cover`, deployed `preview_version`/`live_version`, and store `live` status) using semantic `CheckRow` indicators.

### Navigation & Motion Controls
- Opaque top bar (`--nav-h: 74px`, `background: var(--paper)`, `border-bottom: 1px solid var(--line)`), single-line overflow measurement folding excess links under `More`, pill search input with `/` keyboard focus, compact site theme/language switches, and origin-aware avatar popover.
- Animated `1px` `background-size` underline on `.sh-all` and footer links, crisp `1px` hover lift + scale `.985` press on `.btn`, `--ease-enter` (`cubic-bezier(0.22, 1, 0.36, 1)`) hero rise/settle animations, and explicit Pause/Play controls on the Play Spotlight rotation, Creator `CreatorStudioFrame`, pulsing `CreatorPipelineDiagram`, and `CapabilitiesMarquee`.

## Do's and Don'ts

### Do:
- **Do** define all colors, radii, shadows, and easing tokens in `web/src/ui/tokens.ts` so client bundles and Worker-rendered pages stay in sync.
- **Do** keep UI transitions fast (`150ms–360ms`) using `cubic-bezier(0.23, 1, 0.32, 1)` and respect `prefers-reduced-motion`.
- **Do** preserve every rule required by `tests/standards.mjs` and add corresponding keys to all four locale JSON files whenever adding `t(...)` strings.

### Don't:
- **Don't** add colored left/right accent stripes (> 1px), hard neo-brutalist offset shadows, or text-clipped gradients (`-webkit-background-clip: text`).
- **Don't** stack shadows onto bordered rest-state cards, game tiles, or filter sidebars.
- **Don't** animate layout properties (`width` / `height` on whole panels, or keyframes for toggle states better served by short transitions).
