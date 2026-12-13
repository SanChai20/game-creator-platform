# Notes for agents working in this repo

Also follow [AGENTS.md](AGENTS.md): the owner's standing rules for payments, risk controls, money-moving flows,
user-facing copy, migrations and shipping.

## Web is the only codebase (standing rule)

HearthCade is maintained for the web only. Every feature is specified, built and changed in `web/` and `src/`, and
every app (the installed PWA today, any future desktop or Android shell) picks it up by hot update, because each app is
a thin shell that loads `https://hearthcade.com`. Players never re-download an app for a change. Do not write
per-app code paths, bundle the web build into a shell, or precache the app shell in `web/public/sw.js`. See
[docs/apps.md](docs/apps.md) for the details and the few exceptions.

## No accent bars (standing design rule)

The owner dislikes stripe indicators, so the site never marks anything with a coloured bar on one side. That covers
left, right, top and bottom border bars, one-sided inset shadows (`inset 4px 0 0 …`, `inset 0 -3px 0 …`), and thin
`::before`/`::after` bars. It applies to tabs, nav items, sub-nav links, cards and card titles, stats, notices, toasts,
badges, quotes, heading underlines, list rows and selected items. Show state another way:

- the current tab or nav item: a filled plate or pill (`background: var(--text)` or the area colour, light text);
- a highlight, a selected row or a callout: a soft tinted background (`rgb(var(--accent-rgb) / .1)`, `var(--sunk)`);
- emphasis: colour and font weight.

Neutral 1px dividers between regions are fine. Triangles, chevrons, ticks and spinners drawn with borders are shapes,
not bars. `tests/no-accent-bars.mjs` reads every stylesheet and component and fails if a stripe comes back.

## Shared surfaces and pills (standing design rule)

The owner wants one look reused everywhere: soft, borderless rounded boxes and neutral pills, like a modern dashboard.
Never draw a box, button or label in a page stylesheet. Add the shared class next to the page's own class and keep the
page rule to layout and spacing: `.surface` (a card or panel), `.surface-sub` (a box inside one), `.surface-float` (a
menu or popover), `.surface-side` (a panel from an edge), and `Button`, `Segmented`, `Badge`, `Card`, `Stat`, `Notice`
from `web/src/ui/components.tsx`. No hairline borders around boxes, no slanted shapes (`--skew` is 0), no uppercase
display type outside page headings. See [web/src/ui/README.md](web/src/ui/README.md) "The look".

**Text fields are filled, never outlined (sanchai, 2026-12-13).** Inputs, selects and textareas (`.hc-input`,
`.hc-select`, `.hc-textarea`, `.input`) are filled wells like the pill groups beside them, on every site. No outline,
border or ring, focus included: focus is an accent-tinted fill, an error a red-tinted fill with its message. The thin
outline tried on 2026-12-12 was dropped because it did not look good; do not bring it back.

**Toggles flip only on the switch (sanchai, 2026-12-13).** Clicking a row's text must never flip its toggle, because
that caused accidental changes. `switchOnlyClick` in `web/src/ui/components.tsx` cancels label clicks for `Switch` and
`.hc-switch`; keep wrapping a switch in its row's `<label>` (the label stays its accessible name) and don't make the row
itself clickable in other ways.
