# rbx-perf

**Mobile-first Roblox performance profiling, hitch detection, and benchmarking workbench.**

`rbx-perf` (CLI binary: `rbxperf`) automates mobile profiling on real hardware—starting with **Android over USB**—with **zero code required inside your Roblox game**.

---

## Why rbx-perf?

- **Roblox Studio device emulation runs on your PC CPU/GPU** and hides real mobile frame drops and thermal throttling.
- **Manual mobile MicroProfiler (`:1338`) browser refreshes** are slow, desynced from gameplay, and make it hard to tell recurring hitches apart from one-off noise.
- **`rbx-perf` automates the entire loop:** pre-flight USB checks, external OS-level live FPS & thermal monitoring, hitch-triggered `:1338` auto-captures, official **LibMP 1.1** decoding in Node.js (no browser needed), synced `scrcpy` gameplay clips, recurring-hitch clustering, and objective before/after `diff` verdicts.

---

## Key Features

- **100% zero-code-in-game by default** — Works on any retail Roblox experience via `adb forward` + Android `SurfaceFlinger --latency` (0 ms Luau, 0 network observer effect).
- **Official LibMP 1.1 decoder (vendored)** — Decodes modern Roblox MicroProfiler captures directly in Node.js in ~170 ms per 60-frame capture, extracting frame time, GPU time, `waitOnGpu`, and top CPU scopes.
- **Hitch detection & clustering** — Triggers automatically on absolute or rolling-median spikes with cooldown guards, then groups hitches by culprit signature and severity.
- **Synced gameplay video clips** — Optional `scrcpy` + `ffmpeg` 30s rolling ring buffer slices a 6-second MP4 clip (4s pre + 2s post) around each captured hitch.
- **Objective before/after `diff`** — Emits `IMPROVED`, `REGRESSED`, `NO_CHANGE`, `INCONCLUSIVE_THERMAL`, or `INCONCLUSIVE_MISMATCH` using noise-floor, graphics-flag, and battery-temperature guards.
- **Agent-first CLI & MCP server** — Every command supports `--json`, and `rbxperf mcp` exposes 9 stdio tools so AI coding agents can run diagnostics and reason about peaks directly.
- **Thin local Light/Dark Web UI (`rbxperf ui`)** — Live Monitor, Hitch Inbox (synced `<video>` clip + **embedded offline LibMP 1.1 interactive flame-graph viewer**), and Session Diff. Cross-platform host (Linux, macOS, Windows).

---

## Prerequisites

### On your PC
- **Node.js 20+ LTS**
- **`adb`** (`android-tools` / Android Platform Tools)
- **`scrcpy` & `ffmpeg`** *(optional, for synced gameplay video clips)*

### On your Android device (nothing to install)
1. Enable **Settings → Developer Options → USB Debugging** and trust your PC.
2. Open Roblox → **Settings → MicroProfiler → On**.

---

## Quick Start

```bash
git clone https://github.com/unyxed/rbx-perf.git
cd rbx-perf
npm install
npm run build

# 1. Verify USB, device thermals, adb forward, and :1338 reachability
node dist/cli/index.js doctor --fix

# 2. Live zero-code watch (30s) — streams FPS/thermals and auto-captures hitches
node dist/cli/index.js watch --duration 30 --tag lobby --flag graphics=5 --flag graphicsMode=manual

# 3. Single immediate capture (default: 60 frames)
node dist/cli/index.js capture --tag lobby --flag graphics=5

# 4. Analyze a session (add --reparse to upgrade older captures with LibMP 1.1)
node dist/cli/index.js analyze <session-id>

# 5. Compare baseline vs candidate with thermal & noise-floor checks
node dist/cli/index.js diff <baseline-id> <candidate-id>

# 6. Open the local Light/Dark Web UI (http://127.0.0.1:4321)
node dist/cli/index.js ui
```

Run `npm run check` to execute strict TypeScript typechecking, the automated Vitest suite, and the production build.

---

## AI Agent Integration (MCP)

Add `rbx-perf` as an MCP stdio server so agents can call `perf_doctor`, `perf_watch_start`, `perf_watch_status`, `perf_watch_stop`, `perf_capture`, `perf_list_sessions`, `perf_analyze`, `perf_get_hitch`, and `perf_diff`:

```json
{
  "mcpServers": {
    "rbx-perf": {
      "command": "node",
      "args": ["/path/to/rbx-perf/dist/cli/index.js", "mcp"]
    }
  }
}
```

---

## Status & Roadmap

- **Phases 0–5 (Implemented):** Architecture, Android USB `doctor`/`capture`/`watch`/`bench`, Experience→Place→Session hierarchy, vendored LibMP 1.1 decoder, Android 16 `SurfaceFlinger --latency` poller, hitch engine, `scrcpy` MKV video slicing, `analyze`/`diff`, 11-tool MCP server, Light/Dark Web UI with embedded LibMP viewer, optional LAB-only `PerfAgent` bridge (`toggle` + A/B Workbench), and `IosAdapter` / `LocalPcAdapter`.
- **Remaining:** Live verification on real iOS hardware, macOS/Windows hosts, and LAB `PerfAgent` tunnel testing.

See [docs/ROADMAP.md](docs/ROADMAP.md) for details.

---

## Documentation

| Document | Purpose |
|---|---|
| [AGENTS.md](AGENTS.md) | Architectural invariants and rules for AI agents maintaining this repo |
| [DESIGN.md](DESIGN.md) | Light/Dark UI design tokens and visual rules |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Three-layer architecture, pluggable adapters, and layout |
| [docs/ANDROID_PIPELINE.md](docs/ANDROID_PIPELINE.md) | Zero-code Android USB pipeline, Android 16 BLAST notes, and measured benchmarks |
| [docs/CLI_AND_MCP.md](docs/CLI_AND_MCP.md) | CLI command reference and MCP tool catalog |
| [docs/DATA_FORMATS.md](docs/DATA_FORMATS.md) | Immutable session layout and JSON schemas |
| [docs/IN_GAME_BRIDGE.md](docs/IN_GAME_BRIDGE.md) | Optional v2 LAB-only `PerfAgent` bridge design |
| [docs/UI_DESIGN.md](docs/UI_DESIGN.md) | Local Web UI layout and interaction spec |
| [docs/ROADMAP.md](docs/ROADMAP.md) | Phased delivery roadmap |

## License

MIT — see [LICENSE](LICENSE). Vendored Roblox LibMP 1.1 assets under `vendor/libmp/1.1/` are distributed under their own MIT license (see [vendor/libmp/1.1/README.md](vendor/libmp/1.1/README.md)).
