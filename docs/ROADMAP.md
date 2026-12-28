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

## Phase 4 — Optional In-Game Bridge (`PerfAgent`) *(Implemented)*
**Goal:** Remote PC→mobile A/B GPU toggles, phase labels, and deterministic automated benchmarks in LAB places.
- [x] `luau/PerfAgent/` (LAB-only gated, zero idle cost).
- [x] `src/bridge/bridge-server.ts` (`BridgeState`, piggybacked toggle command responses + acks).
- [x] `rbxperf toggle`, `rbxperf bench` (3-window baseline sandwich), MCP tools (`perf_list_toggles`, `perf_set_toggle`), and Web UI **A/B Workbench** view.

## Phase 4.5 — Memory Treemap, X-Ray Scopes, Ownership Split & Client/Server Twin Mode *(Implemented)*
- [x] LibMP 1.1 memory breakdown with **4-bucket Ownership Split** (`Your Game` vs `Roblox App/Core` vs `MicroProfiler Buffer` vs `Untracked OS/Driver`).
- [x] Per-scope X-Ray memory allocations extracted directly from `EVENT_MEM_SCOPE_STATS` (inclusive & self bytes).
- [x] Interactive Disk-Tree Treemap with ownership filters, Android 2/3/4 GB RAM gauges, Memory Leak Diff, and Studio Asset-ID Census import.
- [x] LibMP metadata auto-detection (`placeId`, `build`, `qualityLevel`, `graphicsMode`), human-readable session IDs, and `placeId` auto-routing.
- [x] Topbar **`Client | Server`** twin mode switch unifying all views for both targets.

## Phase 5 — Multi-Platform Extensions *(Implemented — Hardware Verification Pending)*
**Goal:** Extend cleanly behind `DeviceAdapter` without changing core/CLI/MCP/UI.
- [x] **`IosAdapter`:** iPhone/iPad via `:1338` over Wi-Fi (`--adapter ios --host <ip>`) or USB `iproxy`.
- [x] **`LocalPcAdapter`:** local Roblox desktop client `:1338` (`--adapter local-pc`) + host OS metrics.
- [ ] Cross-platform live verification on macOS, Windows, and real iOS hardware.
