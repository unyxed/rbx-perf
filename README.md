# rbx-perf

**Mobile-first Roblox performance profiling, hitch detection, and benchmarking workbench.**

`rbx-perf` (CLI binary: `rbxperf`) replaces manual browser refreshes on Roblox's mobile MicroProfiler (`:1338`) with an automated, repeatable, AAA-style mobile profiling workflow. It works across any Roblox project without requiring edits to your game code.

> **Status:** Phase 0 — Architecture & specification only. No application code has been written yet. Review the docs below before implementation starts.

---

## Core Principles

1. **100% zero-code-in-game by default.**
   v1 profiles any retail Roblox experience on a real mobile device with zero Luau scripts, zero remotes, and zero network observer effect. An optional, strictly LAB/dev-only in-game bridge (`PerfAgent`) is designed for later phases when you want remote PC→mobile A/B toggles and deterministic automated benchmarks.
2. **Agent-first & human-friendly.**
   Every core capability is exposed through a JSON-first CLI (`rbxperf ... --json`) and a thin MCP server (`rbxperf mcp`). AI agents on your system can run pre-flight checks, trigger or watch captures, cluster recurring hitches, diagnose root causes, and diff fixes—so you do not have to read raw flame graphs yourself. When you *do* want visuals, `rbxperf ui` serves a thin local Web UI with live graphs, synced gameplay video clips, and interactive flame graphs.
3. **Mobile-first, cross-platform host.**
   v1 targets **Android over USB** (phones and tablets). All device-specific logic sits behind a pluggable `DeviceAdapter` so **iOS** (iPhone/iPad) and optionally **PC** can be added later without redesigning the core. The host tool itself is built to run cleanly on **Linux, macOS, and Windows**.
4. **AAA measurement discipline.**
   No guesswork or unverified claims: mandatory `doctor` pre-flight checks, continuous battery/thermal monitoring, immutable self-contained session bundles, and objective before/after `diff` verdicts with noise-floor and thermal-drift guards.

---

## Documentation

| Document | Purpose |
|---|---|
| [AGENTS.md](AGENTS.md) | Rules, invariants, and workflow for AI agents maintaining this repo |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | System layers, proposed tech stack, pluggable adapters, and planned repo layout |
| [docs/ANDROID_PIPELINE.md](docs/ANDROID_PIPELINE.md) | v1 zero-code Android-over-USB pipeline (`adb`, `SurfaceFlinger`, `:1338`, `scrcpy`, thermal, parsing, honest platform limits) |
| [docs/CLI_AND_MCP.md](docs/CLI_AND_MCP.md) | CLI command reference, flags, MCP tool catalog, and example agent workflows |
| [docs/DATA_FORMATS.md](docs/DATA_FORMATS.md) | Immutable session layout and JSON schemas (`meta.json`, `summary.json`, `hitches.json`, `diff` verdicts) |
| [docs/IN_GAME_BRIDGE.md](docs/IN_GAME_BRIDGE.md) | Optional v2 LAB-only `PerfAgent` Luau bridge for PC→mobile A/B toggles, phase labels, and automated benchmarks |
| [docs/UI_DESIGN.md](docs/UI_DESIGN.md) | Thin local Web UI (`rbxperf ui`): Live Monitor, Hitch Inbox, Session Diff, Remote A/B Workbench |
| [docs/ROADMAP.md](docs/ROADMAP.md) | Phased delivery milestones, exit criteria, and open review decisions |
