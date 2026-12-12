# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

- **Web game players (desktop and mobile browsers):** Discover, search, browse, try, purchase, gift, bookmark, and immediately play HTML5/WebGL browser games with zero installation.
- **Indie and AI-native creators / studios:** Orchestrate coding agents inside the browser Web Workbench or connect external agents (Claude, Codex, Cursor, ChatGPT) over MCP/ACP to build, verify, publish, price, analyze, and roll back web games and reusable build skills.
- **Operations administrators:** Manage platform settings, moderation reports, refunds, users, and catalog approvals on a separate admin origin.

## Product Purpose

HearthCade is a dual-sided web game arcade and AI-agent game creation studio: players get instant, zero-install browser play with transparent ratings, achievements, discovery queues, jams, and friend gifting; creators get end-to-end cloud hosting, automated real-browser verification, live telemetry, monetization, and a Creator Store for sharing reusable agent build skills.

## Positioning

- **Three-origin separation:** `hearthcade.com` (Play storefront & inline player), `creator.hearthcade.com` (Creator Studio, Console, Web Workbench, Docs, Creator Store), and `admin.hearthcade.com` (Admin operations console).
- **Automated real-browser verification:** Every game build is verified inside a real browser (startup readiness, safe areas, controls, zero human review backlog) before going live with instant rollback.
- **Native AI-agent authoring:** Creators can run multi-agent teams directly in the browser Web Workbench or plug in MCP/ACP tools, and optionally share their game's build skill on the Creator Store.

## Operating Context

- Desktop (`1280px+`) and mobile (`390px`) browsers plus installable PWA Home Screen mode (`html.app` with safe-area handling).
- Multilingual delivery across English, Simplified Chinese (`zh-CN`), Traditional Chinese (`zh-TW`), Japanese (`ja`), Korean (`ko`), and Spanish (`es`).
- Both Day (light) and Night (dark) themes across Play, Creator, and Admin origins.

## Capabilities and Constraints

- React + TypeScript + Vite frontend bundled into Cloudflare Workers with D1/R2/KV backend.
- Zero CSS accent bars (`border-left`/`border-right` colored bars > 1px are prohibited by `tests/no-accent-bars.mjs`).
- Strict `tests/standards.mjs` contracts govern core hero typography/clamps, card `16/10` aspect ratio, title size, inline player exit button, SDK touch safe areas, and prose line width (`72ch`).
- 100% i18n coverage enforced across `web/src/i18n/{zh-TW,ja,ko,es}.json` alongside inline English/Simplified Chinese `t(...)` pairs.
- No fabricated metrics, testimonials, or unverified claims; every stat, checklist, and chart renders live API data.

## Brand Commitments

- **Name:** HearthCade (`hearthcade.com`, `creator.hearthcade.com`).
- **Typography:** Self-hosted `Hubot Sans` (play display), `Mona Sans` (text everywhere and creator headings), `JetBrains Mono` (code), paired with regional CJK system stacks. The workbench keeps `Bricolage Grotesque` / `Geist` / `Geist Mono`. The exact stacks are in `web/src/ui/tokens.ts`.
- **User preference & craft direction:** Tactile large pill buttons, generous breathing room and crisp rhythm, soft rounded hardware-inspired surfaces, authentic original visual voice rather than generic SaaS dark/neon or warm-cream+coral defaults.

## Product Principles

1. **Instant play & immediate creation:** Keep the path from browse to playable game—and from prompt to verified preview—direct and unobstructed.
2. **Hardware-grade legibility:** Telemetry, status pills, version history, and analytics use tabular numerals, crisp contrast, and single-layer surface depth.
3. **Earn trust through truth:** Show real verification results, real platform-measured play metrics, and honest publish readiness without fake social proof.
4. **Cohesive dual identity:** Play feels energetic and kinetic; Creator feels calm and instrument-precise, while both unmistakably belong to the same HearthCade press.
