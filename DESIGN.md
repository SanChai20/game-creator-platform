---
name: HearthCade
description: Dual-origin Taste Skill 2.5.1 visual system — Night & Sky Blue editorial arcade for Play (hearthcade.com), Sheet & Biro Swiss studio for Creator (creator.hearthcade.com), with a compact Workbench look around the embedded bench.
colors:
  play-night-paper: "#0a0d14"
  play-night-surface: "#131824"
  play-night-sunk: "#06080d"
  play-night-rise: "#1b2233"
  play-night-text: "#e9edf3"
  play-night-muted: "#8891a1"
  play-night-accent: "#5ab9fc"
  play-night-on-accent: "#0a0d14"
  play-statement-sky: "#c6d3df"
  play-day-paper: "#eef3fa"
  play-day-surface: "#ffffff"
  play-day-accent: "#0f52cc"
  creator-day-paper: "#f3f4f6"
  creator-day-surface: "#ffffff"
  creator-day-sunk: "#e9eaee"
  creator-day-text: "#15161a"
  creator-day-muted: "#565b66"
  creator-day-accent: "#3d4fd1"
  creator-night-paper: "#121316"
  creator-night-surface: "#1b1c20"
  creator-night-accent: "#5b69d6"
  creator-night-accent-text: "#9db0f5"
  admin-amber: "#b45309"
  status-good: "#0f7a52"
  status-bad: "#c8281e"
  status-warn: "#a8550a"
typography:
  play-display:
    fontFamily: "Hubot Sans, ui-sans-serif, system-ui, sans-serif"
    fontStretch: "125%"
  play-body:
    fontFamily: "Mona Sans, ui-sans-serif, system-ui, sans-serif"
    fontSize: "16px"
  play-mono:
    fontFamily: "JetBrains Mono, ui-monospace, SF Mono, monospace"
  creator-display:
    fontFamily: "Mona Sans, ui-sans-serif, system-ui, sans-serif"
    fontStretch: "100%"
    fontWeight: 760
    letterSpacing: "-0.03em"
  creator-body:
    fontFamily: "Mona Sans, ui-sans-serif, system-ui, sans-serif"
    fontSize: "15px"
  creator-mono:
    fontFamily: "JetBrains Mono, ui-monospace, SF Mono, monospace"
rounded:
  play-btn: "6px"
  play-card: "14px"
  creator-btn: "12px"
  creator-ctrl: "12px"
  creator-card: "16px"
spacing:
  wrap: "1280px"
  nav: "72px"
  gutter: "max(clamp(20px, 5.5vw, 80px), env(safe-area-inset-left, 0px), env(safe-area-inset-right, 0px))"
---

# Design System: HearthCade

> **Source of truth.** Colours, fonts, sizes, spacing and radii are defined once, in `web/src/ui/tokens.ts`. Where this file
> or another document disagrees with it, the tokens win; update the document. The creator-site values below were
> brought in line with the tokens on 2026-12-12.

## Overview

HearthCade runs two deliberately distinct Taste Skill 2.5.1 visual systems across its two public origins, plus the Workbench look (`data-workbench="1"`) for the page that hosts the embedded bench (`web/src/pages/Bench.tsx`):

1. **HearthCade Play (`hearthcade.com` · `gaming`) — "Night & Sky Blue" (`blue-black-cornflower`)**:
   - Defaults to **Night** (`#0a0d14` canvas, `#131824` surface, `#e9edf3` ink, `#5ab9fc` sky-blue accent with `#0a0d14` dark ink on accent), with a crisp blueprint Daylight counterpart (`#eef3fa` / `#ffffff` / `#0f52cc`).
   - Typography: wide **Anybody** (`font-stretch: 112%`, weight `500`) display + **Onest** body + **Martian Mono** telemetry.
   - Geometry: `soft` architectural radii (`6px` buttons, `10px` media, `14px` cards) with crisp rectangular solid buttons (`data-buttons="solid"`).
   - Signature Surfaces & Moments:
     - **Full-bleed `photo` Hero** (`Spotlight`): full-bleed game key art with **`liquid-hover`** interactive ripple canvas (`taste-fx.tsx`) and a solid editorial panel (`.hero-box`) in `var(--paper)` on the left—zero muddy gradient scrim over artwork—anchored by a single-line telemetry ribbon.
     - **`marquee-row` Category Strip** (`CategoryMarquee`): continuous editorial genre ticker directly beneath the hero with hover-pause and accessible Pause toggle.
     - **`silk-folds` Media Band** (`.band-silk.ink`): mid-page WebGL anisotropic satin shader in blue-black-cornflower behind interactive rankings, Challenges, Jams, and Staff Lists, with CSS fallback and Pause button.
     - **`close-word` + `footer-statement`**: closing band breaks out into the lit Sky ground (`#c6d3df` / `#0a0d14` ink in Night; inverted `#0a0d14` in Day) crowned by an edge-to-edge monumental `HEARTHCADE` wordmark.

2. **HearthCade Creator (`creator.hearthcade.com`, also admin) — "Quiet software"**:
   - Neutral tone steps: day paper `#f3f4f6` with white surfaces, night paper `#121316` with `#1b1c20` surfaces; one indigo accent (`#3d4fd1` day, `#5b69d6` night, accent text `#3a4bc4` / `#9db0f5`). The background stays plain everywhere on the creator site, public pages included (no ember dot grid; sanchai, 2026-12-12).
   - Typography: **Mona Sans** for headings (100% width, weight ~760, tracking `-0.03em`) and text (15px base), **JetBrains Mono** for code.
   - Geometry: three radii only: `--r-card` 16px for outer boxes (`.surface`, `.ap-panel`), `--r-ctrl` 12px for controls and boxes inside them, `--r-pill` for pills (`tests/radius-scale.mjs`). Buttons 44px (`--btn-h`), large 52px, list and nav items 40px.
   - Layout: 256px left sidebar, breadcrumb top bar with a Ctrl+K palette, large page title, borderless panels; text fields carry a 1.5px outline that turns indigo on focus (the one exception to "no hairlines", see CLAUDE.md). Sign-in and sign-up use the same look.

3. **Workbench (`data-workbench="1"`)**:
   - Navigating to `/console/workbench` or `/workbench` sets `document.documentElement.dataset.workbench = '1'` (pre-paint in `web/index.html` and on SPA transitions in `web/src/main.tsx`) for the compact Studio Teal (`#0b6e68`) tokens of the bar around the embedded bench; the bench's own brand is set to the same tokens.
   - The game preview plays beside the bench on HearthCade's own page (`web/src/bench-preview.tsx`), never inside the bench: a preview opens only for a signed-in person on the platform's pages.

## Named Rules
- **One-Voice Origin Rule**: Play and Creator each keep their own palette (Creator: the indigo accent in `creatorDayTheme` / `creatorNightTheme`, `web/src/ui/tokens.ts`); never mix palettes across origins.
- **Zero-Violet Rule**: Violet/purple/lavender tones are excluded across all tokens, effects, and shaders.
- **Zero-Stripe Rule (`tests/no-accent-bars.mjs`)**: Never use colored side border bars (`>= 1.5px`), one-sided inset shadows, or thin pseudo-element stripes. Nav/footer links use `1px` `background-image` drawn underlines.
- **Standards Contract (`tests/standards.mjs`)**: Baseline rules for `.hero-body h2`, `.hero-body .lede`, `.gp-head h1`, `.game .art`, `.game-b h3`, and `.prose` remain intact for automated listing checks.
- **Motion & Effects Discipline**: Every WebGL/canvas surface (`silk-folds`, `painterly-landscape`, `liquid-hover`) ships an instant CSS fallback, honours `prefers-reduced-motion` and the site `Effects` toggle (`fxPref`), and provides explicit Pause controls on continuous motion.
