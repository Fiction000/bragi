# Bragi Icon System (`ICONS.md`)

Single source of truth for Bragi's unified custom SVG icon set (Plan A: letterpress hairline).
Component registry: [`apps/editor/src/icons.tsx`](apps/editor/src/icons.tsx) (`<BragiIcon />`).
Channel / view / scope resolvers: [`apps/editor/src/icon-resolve.ts`](apps/editor/src/icon-resolve.ts).

## Origin

- Approved as Plan A ("活版極細ライン 1.25px") to match Bragi's quiet letterpress paper sheet: 1px hairlines (`--border`, `--rule`), Shippori Mincho / Noto Sans JP typography, and burnished brass accents (`--accent-mark`, `--accent-text`).
- Built in-house with zero external icon packages so every glyph shares one stroke weight, corner radius, and optical density across light and dark themes.

## Rules

| Trait | Value (in `viewBox` units) |
| --- | --- |
| Canvas | `viewBox="0 0 16 16"`, `1` unit = `1px` at 16px |
| Live area | `2.25` to `13.75` (`11.5`–`12.5` units, centered at `8, 8`) |
| Keyshapes | Square `10.5×10.5`–`11×11`, circle `r="5.5"`, landscape rect `11.5×10.5`, portrait rect `10.5×11.5` |
| View | Straight-on orthographic only; no perspective or isometric projection |
| Construction | Stroked open/closed paths only (`fill="none"`, `stroke="currentColor"`), no filled duotone washes |
| Weight | `stroke-width="1.25"` uniform (`BRAGI_ICON_STROKE = 1.25`); never override in CSS |
| Caps & joins | `stroke-linecap="round"`, `stroke-linejoin="round"` |
| Corner radius | `rx="1.2"` on rectangular frames (aligns with `--radius-sm: 2px`), `rx="1.4"` on code badge (`ch-zenn`), `rx="1.6"` on agent head (`agent-ci`) |
| Color | `currentColor` only — no hardcoded hex/rgb values in SVG. Default resting ink is `var(--ink-muted)`. Burnished brass (`var(--accent-mark)` on category headings; `var(--accent-text)` on active sidebar rows) is the only accent color. |
| Negative space | Minimum gap `>= 1.0` unit (target `>= 1.4` units) so interior cuts remain crisp down to 13–14px |
| Accessibility | Decorative icons adjacent to text carry `aria-hidden="true"` and `focusable="false"` |
| Prohibitions | No `box-shadow`, no gradients, no `border-top` / `border-left` accent bars, no emoji, and no redrawn third-party brand logos |

## Sizes

One 16×16 drawing serves all UI placements; gaps are verified at the smallest rendered size (`13px`):

- `15px` — Left sidebar navigation items (`.side-icon`)
- `14px` — Draft category section headings (`.q-group-icon`), editor topbar action buttons (`.source-toggle`, `.finish-primary`), decision ledger tabs (`.ledger-tab-icon`) and scope column (`.cell-scope-icon`), onboarding/setup inline checkmarks
- `13px` — Editor masthead medium label (`.doc-medium-icon`)
- `16px`–`18px` — Onboarding 3-beat cards, `#/setup` 3-step visual flow headings, and desktop list page heading (`.dash-view-icon`)

## Set (21 Icons)

- **Sidebar (Drafts)**: `my-turn`, `agent-ci`, `others`, `published`, `all-drafts`
- **Sidebar (Judgments, Copy, Management)**: `proposals`, `ledger`, `ui-copy`, `archived`, `settings`
- **Channels & Category Sections**: `ch-sns`, `ch-zenn`, `ch-note`, `ch-site`, `ch-poetry`
- **Setup & Editor Actions**: `setup-folder`, `setup-agent`, `setup-return`, `editor-source`, `editor-done`, `edit-pen`

## Decisions

- **Brand marks and official logos stay outside this set**: `BrandWordmark`, `BrandEmblem`, `ThreeStrings` (`apps/editor/src/brand-mark.tsx`), and the official GitHub mark (`apps/editor/src/setup.tsx`) are intentionally excluded and must not be redrawn in the 1.25px UI stroke style.
- **No X/Twitter brand mimicry**: `ch-sns` uses a generic speech-bubble glyph rather than an X logo so it stays durable across social channels and avoids counterfeit brand marks.
- **Ledger scope metaphor**: `draft` (`記事`) uses `ch-note` (single page), `medium` (`媒体`) uses `ch-poetry` (open book / publication), and `global` (`全体`) uses `ch-site` (globe) to communicate narrow-to-wide scope at a glance without inventing three extra one-off glyphs.
- **Unknown channel fallback**: `channelIconFor()` falls back to `all-drafts` so custom or unclassified sections still anchor visually without implying a wrong platform.
- **Single-tone Plan A over duotone/medium**: 16% tinted fills (Plan B) and 1.45px strokes (Plan C) were rejected to keep the paper surface flat and preserve visual hierarchy next to thin 1px rules.

## Neighbors

When adding a new icon, render it at 16px and 32px beside these three contrasting references in light and dark themes:

- `my-turn` (open vertical arrow + tray silhouette)
- `ch-site` (circular outer keyshape with interior curves)
- `settings` (horizontal rails with two circular knobs)
