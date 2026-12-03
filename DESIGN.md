---
name: HearthCade
description: Dual-origin Taste Skill 2.5.1 visual system — Night & Sky Blue editorial arcade for Play (hearthcade.com), Sheet & Biro Swiss studio for Creator (creator.hearthcade.com), with an isolated shield preserving the untouched ACP Workbench.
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
  creator-day-paper: "#ffffff"
  creator-day-surface: "#f4f4f4"
  creator-day-sunk: "#ebebeb"
  creator-day-text: "#111111"
  creator-day-muted: "#6b6b6b"
  creator-day-accent: "#1a4be0"
  creator-night-paper: "#0b0d12"
  creator-night-surface: "#13161f"
  creator-night-accent: "#2f64f2"
  creator-night-accent-text: "#78a5ff"
  admin-amber: "#b45309"
  status-good: "#0f7a52"
  status-bad: "#c8281e"
  status-warn: "#a8550a"
typography:
  play-display:
    fontFamily: "Anybody, ui-sans-serif, system-ui, sans-serif"
    fontStretch: "112%"
    fontWeight: 500
    letterSpacing: "-0.025em"
  play-body:
    fontFamily: "Onest, ui-sans-serif, system-ui, sans-serif"
    fontSize: "15.5px"
    lineHeight: 1.55
  play-mono:
    fontFamily: "Martian Mono, ui-monospace, SF Mono, monospace"
  creator-display:
    fontFamily: "Instrument Sans, ui-sans-serif, system-ui, sans-serif"
    fontStretch: "96%"
    fontWeight: 500
    letterSpacing: "-0.036em"
  creator-mono:
    fontFamily: "DM Mono, ui-monospace, SF Mono, monospace"
rounded:
  play-btn: "6px"
  play-card: "14px"
  creator-btn: "999px"
  creator-card: "8px"
spacing:
  wrap: "1280px"
  nav: "72px"
  gutter: "max(clamp(20px, 5.5vw, 80px), env(safe-area-inset-left, 0px), env(safe-area-inset-right, 0px))"
---

# Design System: HearthCade

## Overview

HearthCade runs two deliberately distinct Taste Skill 2.5.1 visual systems across its two public origins, plus a dedicated isolation shield that keeps the ACP Workbench (`web/src/workbench/*`, `web/src/pages/Workbench.tsx`) 100% untouched:

1. **HearthCade Play (`hearthcade.com` · `gaming`) — "Night & Sky Blue" (`blue-black-cornflower`)**:
   - Defaults to **Night** (`#0a0d14` canvas, `#131824` surface, `#e9edf3` ink, `#5ab9fc` sky-blue accent with `#0a0d14` dark ink on accent), with a crisp blueprint Daylight counterpart (`#eef3fa` / `#ffffff` / `#0f52cc`).
   - Typography: wide **Anybody** (`font-stretch: 112%`, weight `500`) display + **Onest** body + **Martian Mono** telemetry.
   - Geometry: `soft` architectural radii (`6px` buttons, `10px` media, `14px` cards) with crisp rectangular solid buttons (`data-buttons="solid"`).
   - Signature Surfaces & Moments:
     - **Full-bleed `photo` Hero** (`Spotlight`): full-bleed game key art with **`liquid-hover`** interactive ripple canvas (`taste-fx.tsx`) and a solid editorial panel (`.hero-box`) in `var(--paper)` on the left—zero muddy gradient scrim over artwork—anchored by a single-line telemetry ribbon.
     - **`marquee-row` Category Strip** (`CategoryMarquee`): continuous editorial genre ticker directly beneath the hero with hover-pause and accessible Pause toggle.
     - **`silk-folds` Media Band** (`.band-silk.ink`): mid-page WebGL anisotropic satin shader in blue-black-cornflower behind interactive rankings, Challenges, Jams, and Staff Lists, with CSS fallback and Pause button.
     - **`close-word` + `footer-statement`**: closing band breaks out into the lit Sky ground (`#c6d3df` / `#0a0d14` ink in Night; inverted `#0a0d14` in Day) crowned by an edge-to-edge monumental `HEARTHCADE` wordmark.

2. **HearthCade Creator (`creator.hearthcade.com` · `software`) — "Sheet & Biro" (`white-link-blue`)**:
   - Defaults to **Day** (`#ffffff` sheet, `#f4f4f4` surface, `#111111` ink, `#1a4be0` biro cobalt accent), with a carbon Night counterpart (`#0b0d12` / `#13161f` / `#2f64f2`, link text `#78a5ff`).
   - Typography: tight **Instrument Sans** (`font-stretch: 96%`, tracking `-0.036em`, weight `500`) + **DM Mono** code/telemetry.
   - Geometry: `sharp` developer-tool radii (`4px/6px/8px` cards & frames) paired with full-pill primary CTAs (`data-buttons="pill"`) and tonal secondary buttons.
   - Signature Surfaces & Moments:
     - **Centered Navigation (`nav-centre`)**: 3-column desktop grid centering links on the viewport axis, with the `stack` 3-bar cobalt mark (`BrandMark`).
     - **`centred` Hero + `painterly-landscape` Studio Frame**: centered headline with inline `stack` mark, `bg-topglow` atmospheric wash, official full-color tool marks, and a 1280px WebGL `painterly-landscape` canvas holding the live dark-ink Workbench preview window dissolving cleanly at its foot into `var(--paper)`.
     - **`counter-rolls` Proof Ledger** (`OdometerValue`): vertical digit-strip odometer rolling live creator economics and game counts.
     - **`pinned-chapters` Workflow** (`CreatorWorkflowChapters`): 2-screen sticky scroll narrative (`01`–`04`) transitioning live studio captures (MCP handshake, scene diff, headless Chromium audit, edge release), degrading cleanly to stacked cards on mobile and reduced motion.
     - **Dark Architectural Band** (`CreatorPipelineDiagram`): `#111111` band with cobalt `#4e7eff` pulsing SVG signal traces and Pause toggle, followed by sharp `Start building` cards, `bg-dusk` Creator Store bento, and **`close-word` + `footer-dark`**.

3. **ACP Workbench Shield (`data-workbench="1"`)**:
   - Navigating to `/console/workbench` or `/workbench` sets `document.documentElement.dataset.workbench = '1'` (both pre-paint in `web/index.html` and on SPA transitions in `web/src/main.tsx`), restoring 100% of the legacy Mineral Alabaster / Obsidian Console + Studio Teal (`#0b6e68`) + `Bricolage Grotesque` / `Geist` / `Geist Mono` + `18px`/`999px` tokens and control geometry without modifying any file in `web/src/workbench/` or `web/src/pages/Workbench.tsx`.

## Named Rules
- **One-Voice Origin Rule**: Play uses Sky Blue (`#5ab9fc` / `#0f52cc`) and Creator uses Biro Cobalt (`#1a4be0` / `#2f64f2`); never mix palettes across origins.
- **Zero-Violet Rule**: Violet/purple/lavender tones are excluded across all tokens, effects, and shaders.
- **Zero-Stripe Rule (`tests/no-accent-bars.mjs`)**: Never use colored side border bars (`>= 1.5px`), one-sided inset shadows, or thin pseudo-element stripes. Nav/footer links use `1px` `background-image` drawn underlines.
- **Standards Contract (`tests/standards.mjs`)**: Baseline rules for `.hero-body h2`, `.hero-body .lede`, `.gp-head h1`, `.game .art`, `.game-b h3`, and `.prose` remain intact for automated listing checks.
- **Motion & Effects Discipline**: Every WebGL/canvas surface (`silk-folds`, `painterly-landscape`, `liquid-hover`) ships an instant CSS fallback, honours `prefers-reduced-motion` and the site `Effects` toggle (`fxPref`), and provides explicit Pause controls on continuous motion.
