# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

- **Web game players (desktop and mobile browsers):** Discover, search, browse, try, purchase, gift, bookmark, and immediately play HTML5/WebGL browser games with zero installation.
- **Individual indie and AI-native creators (solo or collaborating on a project):** Orchestrate coding agents inside the browser Web Workbench, connect external agents (Claude, Codex, Cursor, ChatGPT) over MCP/ACP, or upload web engine exports via CLI to build, verify, publish, price, analyze, and roll back web games and reusable build skills. HearthCade is exclusively for individual natural-person creators and players (including free games, paid games, creator licenses, payouts and tax reporting); company, corporate and business accounts are not supported.
- **Operations administrators:** Manage platform settings, moderation reports, refunds, users, and catalog approvals on a separate admin origin.

## Product Purpose

HearthCade is a dual-sided instant web game arcade and lightweight publishing studio for individual creators: players get instant, zero-install browser play with transparent ratings, achievements, discovery queues, jams, and friend gifting; creators skip heavyweight development and publishing pipelines to test ideas effortlessly, ship playable web games fast, and iterate with built-in cloud hosting, automated real-browser verification, live telemetry, monetization, and a Creator Store for sharing reusable agent build skills.

## Positioning

- **Three-origin separation:** `hearthcade.com` (Play storefront & inline player — instant web games by indie creators), `creator.hearthcade.com` (lightweight Creator Studio, public Creator landing page, Console, Web Workbench, Docs, Creator Store), and `admin.hearthcade.com` (Admin operations console).
- **Lightweight rapid-iteration publishing:** Built for individual creators to go from idea to playable web game in minutes, with automated real-browser verification (startup readiness, safe areas, controls, zero human review backlog) and instant rollback.
- **Native AI-agent authoring & web exports:** Creators can run multi-agent teams directly in the browser Web Workbench, plug in MCP/ACP tools, or upload web engine exports via the `hearthcade` CLI, and optionally share their game's build skill on the Creator Store.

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
