# Roadmap

No application code is written until Phase 0 review is approved.

---

## Phase 0 — Architecture & Spec Review *(Approved — Ready for Phase 1)*
- [x] Standalone repo initialized on branch `main` at `/home/unyxed/Work/rbx-perf`.
- [x] Core specs documented (`README.md`, `AGENTS.md`, `docs/*`).
- [x] Tech stack approved: **TypeScript + Node.js (20+ LTS)**.
- [x] UI direction approved: Light/Dark theme toggle, design-system first (`DESIGN.md`), no default Tailwind gradients or neon glows.

### Remaining Hardware & Validation Items (Phase 1)
1. **Primary DumpParser:** Test Roblox **`LibMP`** (via Lute) vs **`rbx-microprofiler`** first, keeping headless Chromium `CalculateTimers` as fallback.
2. **Android tools on workstation:** Install `adb` (`android-tools`) and `scrcpy` on this machine before running Phase 1 hardware checks (`ffmpeg` is already installed).
3. **Target baseline device:** Confirm the primary low-end Android test phone (model, RAM, Android version) for Phase 1 validation measurements.

---

## Phase 1 — Validation MVP (`doctor` + `capture`)
**Goal:** Prove the Android USB + `:1338` + parser loop works reliably on the real phone.
- Scaffold TypeScript project (`package.json`, `tsconfig.json`, `src/core/`, `src/adapters/android-usb/`, `src/parsers/`).
- Implement `rbxperf doctor` (with `--json`, `--fix`, OS-specific install hints).
- Implement `rbxperf capture` (pulls `/N` over `adb forward tcp:1338 tcp:1338`, records `meta.json` + thermal snapshot).
- Implement `DumpParser` and benchmark against real retail Roblox HTML dumps.
- **Exit criteria:**
  - `doctor` accurately reports ready/warn/fail on Linux + real Android device.
  - Measure and record transfer time, payload size, and stall impact of `/60`, `/120`, and `/300`.
  - Confirm parser outputs accurate `totalMs`, `gpuMs`, and top CPU scopes matching the raw viewer.

---

## Phase 2 — Zero-Code Live Watch & Hitch Engine
**Goal:** Eliminate manual recapturing and desynced gameplay.
- Implement external live FPS/jank polling (`SurfaceFlinger` / `gfxinfo` auto-detection with fallback).
- Implement 2s thermal & CPU clock polling.
- Implement `HitchDetector` with configurable ms/relative thresholds and cooldown guard.
- Implement `scrcpy` + `ffmpeg` 30s rolling ring buffer and synced 6s hitch clip slicing (optional `--no-video`).
- Implement `HitchClusterer` + `SessionStore` + `rbxperf watch` (with TTY hotkeys `Space` / `q`).
- **Exit criteria:** A 60-second live mobile playtest auto-captures hitches, slices synced gameplay clips, records thermals, and writes valid `summary.json` + `hitches.json` with zero game code.

---

## Phase 3 — Analysis, Diffing, MCP Server & Thin Web UI
**Goal:** Full AAA workflow for both AI agents and human review.
- Implement `rbxperf analyze` and `rbxperf diff` (with noise-floor + thermal-drift + comparability verdicts).
- Implement `rbxperf sessions`.
- Implement `rbxperf mcp` wrapping the exact same core library.
- Implement `rbxperf ui` (Live Monitor, Hitch Inbox with synced `<video>` + flame graph, Session Diff).
- **Exit criteria:** An AI agent can run `doctor → watch → analyze → diff` solely via MCP/CLI `--json` and accurately diagnose recurring hitches; a human can inspect any hitch clip + flame graph in `localhost:4321`.

---

## Phase 4 — Optional In-Game Bridge (`PerfAgent`)
**Goal:** Remote PC→mobile A/B GPU toggles, phase labels, and deterministic automated benchmarks in LAB places.
- Add `luau/PerfAgent/` (team/LAB gated, zero idle cost).
- Add `src/bridge/` (`BridgeServer`, piggybacked command responses).
- Add `rbxperf toggle`, automated baseline-sandwich `bench` mode, and Web UI Remote A/B Workbench tab.
- **Exit criteria:** Flipping `shadows`/`particles`/`lights` from PC updates the live Android phone within ~500 ms and produces a drift-checked A/B benchmark table.

---

## Phase 5 — Multi-Platform Extensions
**Goal:** Extend cleanly behind `DeviceAdapter` without changing core/CLI/MCP/UI.
- **`IosAdapter`:** iPhone/iPad via `:1338` over Wi-Fi or `iproxy` USB + optional device metadata.
- **`LocalPcAdapter`** *(optional)*: local Roblox desktop client `:1338` + host OS metrics.
- Cross-platform verification on macOS and Windows hosts.
