# rbx-perf Design System (`DESIGN.md`)

**Aesthetic direction:** Calm, high-contrast engineering instrumentation. Inspired by precision oscilloscopes and clean developer tools — built for long mobile profiling sessions where misleading or loud visuals cost real debugging time.

---

## 1. Banned Anti-Patterns

- **No default Tailwind gradients** (no purple/indigo/blue hero gradients, no gradient buttons).
- **No neon or cyberpunk glows** (no `box-shadow` glow rings, no fluorescent cyan/magenta).
- **No glassmorphism** (no frosted `backdrop-filter: blur` cards).
- **No decorative SaaS clutter** (no hero banners, no fake marketing metrics, no unnecessary drop shadows).

---

## 2. Semantic Color Tokens

First-class **Light** and **Dark** themes toggled from the persistent top bar (`data-theme="light" | "dark"`, defaulting to `prefers-color-scheme`, saved in `localStorage`).

| Token | Role | Light Mode | Dark Mode |
|---|---|---|---|
| `--bg-canvas` | Page background | `#f4f5f6` | `#111316` |
| `--bg-surface` | Primary panels & cards | `#ffffff` | `#181b20` |
| `--bg-recessed` | Nested wells, tables, code/chart plots | `#eceef1` | `#13161a` |
| `--border` | 1 px hairline dividers | `#d5d9df` | `#2a2f38` |
| `--border-strong` | Active focus / selected row border | `#98a2b3` | `#464f5e` |
| `--ink-primary` | Main text & numeric readouts | `#14171c` | `#e7eaef` |
| `--ink-secondary` | Labels, metadata, table headers | `#4c5563` | `#a0a8b5` |
| `--ink-muted` | Hints, empty states, disabled labels | `#6d7685` | `#747d8c` |
| `--accent` | Primary action & active tab indicator | `#1f5ea8` | `#5d97e0` |
| `--accent-soft` | Subtle active background wash | `#e8f0fa` | `#1d2b3d` |
| `--status-pass` | Healthy / improved verdict | `#1b7a46` | `#4ec07d` |
| `--status-pass-bg` | Pass badge background | `#e7f5ed` | `#142a1f` |
| `--status-warn` | Thermal warning / inconclusive | `#9a5b08` | `#e5a640` |
| `--status-warn-bg` | Warn badge background | `#fcf2e1` | `#2d2212` |
| `--status-fail` | Fail / hitch spike / regressed verdict | `#b42318` | `#ee6a5f` |
| `--status-fail-bg` | Fail badge background | `#fdecea` | `#321917` |

---

## 3. Typography

- **UI sans:** `Inter`, system stack (`-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`)
- **Data / numeric mono:** `"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`
- **All numeric tables, FPS/ms readouts, timestamps, and chart axes use `font-variant-numeric: tabular-nums`.**
- Scale:
  - Page title / wordmark: `14px` semibold
  - Section heading: `13px` semibold
  - Body / table cells: `13px` regular
  - Labels / badges / table headers: `11px` uppercase or semibold (`letter-spacing: 0.04em`)
  - Big KPI readout: `24px` mono semibold

---

## 4. Spacing, Radii & Elevation

- **4 px spacing grid:** `4, 8, 12, 16, 20, 24 px`
- **Radii:** `6px` panels/cards · `4px` buttons/inputs/badges · `999px` status dots only
- **Elevation:** Flat 1 px hairline borders only — no drop shadows on cards.
- **Top bar height:** `48px` compact instrumentation header.
- **Focus rings:** `2px solid var(--accent)` with `2px` offset for full keyboard accessibility.

---

## 5. Layout Structure

1. **Compact top header:** Brand mark (`rbx-perf`), primary view tabs (`Live Monitor`, `Hitch Inbox`, `Session Diff`), right-aligned **Theme Toggle** (Light / Dark) and Refresh button.
2. **Live Monitor:** Status strip (device, USB, `:1338`, battery temp) + KPI row + 2 crisp SVG sparklines (FPS/frame-ms with 16.6 ms & 33.3 ms target lines + Thermal °C) + live event log.
3. **Hitch Inbox:** Split workbench — Left pane: session selector + `Clusters` / `Timeline` switcher; Right pane: peak frame breakdown + synced `<video>` clip (when recorded) + **embedded local LibMP 1.1 interactive flame-graph viewer** (`<iframe>`, fullscreen link).
4. **Session Diff:** Baseline vs Candidate selectors + prominent Verdict banner (`IMPROVED` / `REGRESSED` / `NO_CHANGE` / `INCONCLUSIVE_*`) + plain-English reasons + metric delta table + culprit cluster diff table.
