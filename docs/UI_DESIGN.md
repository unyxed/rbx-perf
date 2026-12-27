# Thin Local Web UI (`rbxperf ui`)

No desktop GUI framework (no Electron, no Qt). `rbxperf ui` runs a lightweight local web server (default `http://127.0.0.1:4321`) connected to the core engine over HTTP + WebSocket. Use it when you want visual inspection alongside your `scrcpy` phone window; stay in the CLI or agent chat otherwise.

---

## 1. Layout & Views

### View 1: Live Monitor
Designed to sit side-by-side with the `scrcpy` phone mirror on one monitor:
- **Top status strip:** Device name, USB/ADB status badge, `:1338` MicroProfiler status badge, battery temp °C (color-coded green/amber/red), graphics flag chip, Start/Stop Watch button, and **Bookmark Capture** (`Space`) button.
- **Scrolling real-time charts:**
  - FPS (`avg` + `1% low` band) and frame time (`ms`, horizontal target lines at `16.6 ms` and `33.3 ms`)
  - Thermal trend (`batteryTempC`) & CPU clock summary
  - Hitch markers plotted directly on the timeline (clickable)
- **Live event log:** Captured hitches, suppressed cooldown warnings, and toggle markers.

### View 2: Hitch Inbox
Turn a pile of raw dumps into an actionable triage list:
- **Left pane — Clusters (default) or Chronological Timeline:**
  - Clusters sorted by severity (`count × excessMs`): signature, hitch count, avg/p90/max ms.
  - Filter by tag, minimum ms, or trigger type (`auto` vs `manual`).
- **Right pane — Hitch Inspector:**
  - **Synced 6-second `<video>` clip** (`clips/hitch_xxxx.mp4`) with scrub controls.
  - **Parsed summary header:** total ms, GPU ms, `cpu_waits_for_gpu`, top 5 widest CPU scopes, phase labels.
  - **Embedded / openable interactive MicroProfiler `.html` viewer** (`captures/hitch_xxxx.html`) directly beside the video so you never hunt through Downloads folders.

### View 3: Session Diff
Compare any two sessions visually:
- Side-by-side selector for Baseline vs Candidate session.
- Prominent **Verdict Badge** (`IMPROVED` / `REGRESSED` / `NO_CHANGE` / `INCONCLUSIVE_THERMAL` / `INCONCLUSIVE_MISMATCH`) with plain-English reasons.
- Delta table: FPS avg, 1% low, p90 frame ms, GPU ms avg, jank/hitch counts, start/end temperature.
- Cluster diff table showing which recurring culprit signatures shrank, vanished, or appeared.

### View 4: Remote A/B Workbench *(v2 — shown when `PerfAgent` connected)*
- Live toggle switches synced with registered toggles (`shadows`, `particles`, `lights`, `water`, etc.).
- One-click **Run 10s Baseline Sandwich** benchmark button.
- Results table ranking each toggle by avg FPS gain, 1% low gain, GPU ms saved, and thermal drift flag.

---

## 2. Visual Direction & Theme

- **Design-system first:** Before building UI code, define `DESIGN.md` in the repo root (typography, semantic color tokens, spacing/radius rules, component states) and visually inspect/review the rendered UI in a browser before shipping.
- **Light & Dark theme toggle:** First-class light and dark modes with a persistent toggle in the top bar (respecting `prefers-color-scheme` by default). Both modes are tuned for long profiling sessions and high data legibility.
- **Banned anti-patterns:** Strictly **no** default Tailwind gradients, **no** neon/cyberpunk glows, and **no** generic SaaS template clutter. Aim for a clean, restrained, high-contrast engineering instrumentation aesthetic.

## 3. Design Constraints

- **Fast & minimal dependencies:** Vanilla static frontend or lightweight bundle served directly by `rbxperf ui` — no heavyweight frontend build complexity.
- **Read-only on past sessions:** Viewing sessions never mutates `meta.json`, `captures/`, or `clips/`.
- **Graceful offline mode:** Everything works locally on `127.0.0.1` with zero external CDN dependencies.
- **Clear empty/error states:** If USB disconnects or MicroProfiler is turned OFF on the phone, show the exact `doctor` fix hint instead of hanging spinners.
