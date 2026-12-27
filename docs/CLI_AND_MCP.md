# CLI & MCP Specification

Both humans and AI agents interact with `rbx-perf` through the same core engine:
- **CLI (`rbxperf`)** for terminal usage, scripting, and shell-capable agents.
- **MCP Server (`rbxperf mcp`)** for MCP-capable agents (Antigravity, Claude Code, Codex, etc.).

Every CLI command accepts `--json` (outputs stable JSON on stdout; progress/logs go to stderr).

---

## 1. CLI Commands

### Global Flags

| Flag | Default | Description |
|---|---|---|
| `--json` | `false` | Emit machine-readable JSON on stdout |
| `--device <id>` | auto (if 1 device) | Target device serial/identifier |
| `--sessions-dir <path>` | `./sessions` | Override session storage directory |
| `--quiet` | `false` | Suppress non-essential stderr logs |

### `rbxperf doctor`
Run pre-flight health checks on host dependencies, USB connection, device thermals, `adb forward :1338`, Roblox MicroProfiler reachability, and available dump parsers.
- **Flags:** `--no-video`, `--fix` (auto-runs safe setup like `adb forward tcp:1338 tcp:1338`).
- **Exit codes:** `0` ready · `1` blocking check failed · `2` ready with warnings (e.g. phone hot or `scrcpy` missing).

### `rbxperf sessions`
List stored profiling sessions with compact summary metadata.
- **Flags:** `--tag <str>`, `--limit <n>`.

### `rbxperf capture`
Take a single immediate MicroProfiler snapshot (plus optional video slice and thermal sample) and create/append a session.
- **Flags:**
  - `--session <id>` (optional; creates a new session if omitted)
  - `--frames <n>` (default `120`)
  - `--tag <label>` (repeatable or comma-separated)
  - `--flag <key=val>` (repeatable, e.g., `--flag graphics=5 --flag shadows=off`)
  - `--note <text>`
  - `--no-video`

### `rbxperf watch`
Start a live zero-code profiling session: streams external FPS/jank + thermals, keeps a rolling video buffer, auto-captures MicroProfiler dumps when hitches trigger, parses and clusters them continuously.
- **Flags:**
  - `--duration <seconds>` (optional; runs until Ctrl+C / stop signal if omitted)
  - `--hitch-ms <ms>` (default `45`)
  - `--relative-spike <mult>` (default `2.0` — triggers if frame > `mult ×` rolling median)
  - `--cooldown-ms <ms>` (default `4000`)
  - `--frames <n>` (default `120`)
  - `--max-captures <n>` (safety cap, default `50`)
  - `--tag <label>`, `--flag <key=val>`, `--note <text>`
  - `--no-video`
- **Interactive hotkeys (when TTY, non-`--json`):** `Space` = manual bookmark capture · `q` = stop cleanly and finalize summary.

### `rbxperf analyze <session-id>`
Run or refresh full analysis & recurring-hitch clustering for a stored session. Returns structured bottlenecks, top scopes, GPU vs CPU indicators, thermal trend, and hitch clusters.
- **Flags:** `--reparse` (re-run `DumpParser` on raw `.html` dumps), `--top <n>` (default `10`).

### `rbxperf diff <baseline-id> <candidate-id>`
Compare two sessions and emit an objective verdict with noise-floor and thermal-drift checks.
- **Flags:** `--min-fps-delta <n>` (default `3`), `--min-pct-delta <n>` (default `5`), `--max-temp-delta <c>` (default `3`).
- **Verdicts:** `IMPROVED`, `REGRESSED`, `NO_CHANGE`, `INCONCLUSIVE_THERMAL`, `INCONCLUSIVE_MISMATCH` (e.g., different device or graphics level flag).

### `rbxperf bench`
Guided repeatable benchmark mode.
- **v1 (zero-code):** runs timed baseline → test → baseline windows with clear stderr/JSON prompts so you stay in the same camera view; automatically flags thermal drift if the end baseline dropped below the start baseline beyond tolerance.
- **v2 (with `PerfAgent`):** automates registered toggles and deterministic runs end-to-end (see [IN_GAME_BRIDGE.md](IN_GAME_BRIDGE.md)).
- **Flags:** `--window-sec <n>` (default `10`), `--tag <label>`, `--flag <key=val>`.

### `rbxperf toggle <name> <state>` *(v2 — requires `PerfAgent`)*
Remotely flip a registered toggle on the connected LAB build (e.g., `rbxperf toggle shadows off`, `rbxperf toggle --list`). Returns an explicit error in zero-code mode when no bridge session is connected.

### `rbxperf ui`
Start the thin local Web UI server (`http://localhost:4321` by default) to view live telemetry, Hitch Inbox, synced video clips, interactive flame graphs, diffs, and (v2) remote A/B toggles.
- **Flags:** `--port <n>` (default `4321`), `--host <addr>` (default `127.0.0.1`), `--open`.

### `rbxperf mcp`
Start the MCP server on stdio so AI agents can call `rbx-perf` tools directly.

---

## 2. MCP Tool Catalog (`rbxperf mcp`)

Each tool maps 1:1 to a core library method and returns the exact same JSON schema as the CLI `--json` output.

| MCP Tool | Purpose | Key Parameters |
|---|---|---|
| `perf_doctor` | Verify USB connection, device health, battery temp, `:1338` reachability, tools | `device?`, `fix?`, `noVideo?` |
| `perf_list_sessions` | Browse stored sessions and metadata | `tag?`, `limit?` |
| `perf_capture` | Trigger an immediate MicroProfiler capture + optional clip | `sessionId?`, `frames?`, `tags?`, `flags?`, `note?`, `noVideo?` |
| `perf_watch_start` | Start a background live watch session (returns `sessionId`) | `durationSec?`, `hitchMs?`, `cooldownMs?`, `tags?`, `flags?`, `noVideo?` |
| `perf_watch_status` | Poll live FPS, temp, hitches captured so far | `sessionId` |
| `perf_watch_stop` | Stop a watch session and finalize `summary.json` | `sessionId` |
| `perf_analyze` | Return full analysis, top scopes, GPU/CPU balance, hitch clusters | `sessionId`, `top?`, `reparse?` |
| `perf_get_hitch` | Inspect one specific hitch event (frame breakdown, top scopes, clip/dump paths) | `sessionId`, `hitchId` |
| `perf_diff` | Compare baseline vs candidate session with thermal/noise verdict | `baselineId`, `candidateId`, `minFpsDelta?` |
| `perf_list_toggles` *(v2)* | List toggles registered by a connected `PerfAgent` LAB build | — |
| `perf_set_toggle` *(v2)* | Flip a toggle on the live device | `name`, `value` |

---

## 3. Example Agent Workflows (Fast Back-and-Forth)

### Workflow A — "Why is my phone hitching in battle?"
1. User plays a match on Android plugged into USB and asks their agent: *"Check why my match keeps stuttering."*
2. Agent calls `perf_doctor(fix: true)` → confirms USB + `:1338` ready, notes phone temp `34.2°C`.
3. Agent calls `perf_watch_start(durationSec: 60, tags: ["battle"], flags: { graphics: "5" })`.
4. When done, agent calls `perf_analyze(sessionId)`.
5. Agent reads the structured hitch clusters and replies concisely:
   - *"14 hitches >45ms occurred. 11 cluster under `Replicator_ProcessPackets` (avg 58ms, max 112ms). Steady GPU time is 21ms (likely GPU-limited overall). Temp rose 34.2°C → 36.8°C (clean, no throttling). Next step: check incoming replication bursts in your game repo."*

### Workflow B — "Did my fix actually help?"
1. User applies a fix and republishes to the LAB/STAGING place.
2. Agent runs `perf_watch_start` with the same `graphics: "5"` tag, then `perf_diff(baselineId, candidateId)`.
3. Agent reports the objective verdict (`IMPROVED` / `NO_CHANGE` / `INCONCLUSIVE_THERMAL`) with 1% low, avg FPS, GPU ms, and top scope deltas — never relying on guesswork.
