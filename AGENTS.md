# AGENTS.md — Rules for AI Agents Maintaining `rbx-perf`

Read this fully before editing code or documentation in this repository.

---

## 1. Read Order

1. This file (`AGENTS.md`).
2. [README.md](README.md) — principles and documentation index.
3. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — system boundaries and adapter interfaces.
4. The feature doc for the area you are modifying (e.g., [docs/ANDROID_PIPELINE.md](docs/ANDROID_PIPELINE.md), [docs/CLI_AND_MCP.md](docs/CLI_AND_MCP.md), [docs/DATA_FORMATS.md](docs/DATA_FORMATS.md), [docs/IN_GAME_BRIDGE.md](docs/IN_GAME_BRIDGE.md), [docs/UI_DESIGN.md](docs/UI_DESIGN.md)).
5. If a local `IDEAS.md` exists in the repo root (gitignored), read it to see the user's queued ideas and pick-up notes.

---

## 2. Architectural Invariants

Never violate these without an explicit design update approved by the user:

1. **Zero-code v1 stays zero-code.**
   The default profiling pipeline must never require installing scripts, remotes, or `HttpService` endpoints inside a Roblox game. Anything that runs inside Roblox belongs solely to the optional, opt-in [in-game bridge](docs/IN_GAME_BRIDGE.md).
2. **All device-specific logic lives behind `DeviceAdapter`.**
   Core modules (`HitchDetector`, `CaptureManager`, `HitchClusterer`, `SessionStore`, `DiffEngine`, CLI, MCP, Web UI) must not call `adb`, `scrcpy`, `iproxy`, or OS sysfs paths directly.
3. **All MicroProfiler decoding lives behind `DumpParser`.**
   Parsers must be swappable (primary: `LibMP` / `rbx-microprofiler`; fallback: headless Chromium `CalculateTimers`). Do not couple clustering or diff logic to a single HTML/WASM layout.
4. **JSON-first CLI contract.**
   Every CLI command must support `--json` and emit a stable, documented schema on stdout. Human-readable formatting belongs only on the non-`--json` path (and diagnostics/progress go to stderr when `--json` is set).
5. **MCP server is a thin wrapper.**
   `rbxperf mcp` calls the exact same core library functions as the CLI. Do not duplicate business logic or maintain divergent schemas between CLI and MCP.
6. **No heavy desktop GUI.**
   Human visuals live strictly in the thin local Web UI (`rbxperf ui` served over `localhost`).
7. **Cross-platform host code (Linux, macOS, Windows).**
   - Use `path.join` / `path.resolve` — never hardcode `/` separators or assume POSIX shells.
   - Invoke external binaries (`adb`, `scrcpy`, `ffmpeg`, etc.) with argument arrays (`spawn`/`execFile`), never string-interpolated shell commands (`bash -c ...`).
   - Handle line endings (`\r\n` vs `\n`) when parsing `adb shell` output.
   - Resolve platform-specific binary locations and print OS-accurate install hints in `rbxperf doctor`.

---

## 3. Measurement Honesty Rules

1. **Never fabricate or extrapolate metrics.** If a counter is unavailable on a device (e.g., GPU utilization or per-pass GPU breakdown on a non-debuggable retail Roblox APK), mark it `null` / unavailable with a reason — never invent a value.
2. **Always capture context and caveats.** Every session records device model, Android/OS version, RAM, battery temperature start/end, graphics mode/level (if known/tagged), and whether capture overhead may have affected a frame.
3. **Flag thermal drift and Auto graphics.** Never silently treat a heated session or `Auto` graphics level as a clean A/B comparison. `diff` must emit `INCONCLUSIVE_THERMAL` or warn when prerequisites are violated.
4. **Never claim a game optimization worked** without a real-device `diff` showing an improvement above the measured noise floor.
5. **Separate observer cost from game cost.** When `capture` triggers a `:1338` dump, mark the capture boundary so the serialization stall itself is never reported as a game hitch.

---

## 4. Development & Docs Workflow

- **Branching:** Default branch is `main`. Keep changes focused and logically scoped.
- **Testing & regression discipline:** Every core module, parser, adapter, and CLI contract has automated tests. Run `npm run check` (`typecheck && test && build`) before committing. Whenever a bug or repetitive failure is encountered, add a regression test reproducing it before or alongside the fix so the suite catches it permanently.
- **Docs travel with code:** Any change to a CLI flag, MCP tool, JSON schema, adapter interface, or invariant updates the corresponding doc in `docs/` in the same commit.
- **No speculative scaffolding:** Do not add unused abstractions, dead flags, or placeholder backends that are not part of the active milestone in [docs/ROADMAP.md](docs/ROADMAP.md).
- **Security & privacy:** Never commit captured session artifacts, device serials, API keys, or tunnel URLs.
