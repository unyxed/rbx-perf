# Architecture

`rbx-perf` is organized as a **three-layer system** so humans, scripts, and AI agents all operate on the exact same core engine and session artifacts.

```text
┌───────────────────────────────────────────────────────────────────────────┐
│ Layer 3: Thin Human View                                                  │
│   rbxperf ui  ──► Local HTTP + WebSocket Server (localhost:4321)          │
│                   Live Monitor · Hitch Inbox · Session Diff · A/B Bench   │
├───────────────────────────────────────────────────────────────────────────┤
│ Layer 2: Agent & Script Surface                                           │
│   rbxperf <cmd> --json (CLI)      │      rbxperf mcp (MCP stdio server)   │
├───────────────────────────────────────────────────────────────────────────┤
│ Layer 1: Core Engine (shared TypeScript library)                          │
│   DeviceAdapter · TelemetryCollector · HitchDetector · CaptureManager     │
│   DumpParser · HitchClusterer · SessionStore · DiffEngine · BridgeServer* │
└───────────────────────────────────────────────────────────────────────────┘
         │                       │                         │
   [Device Transport]      [Dump Decoding]         [Optional v2 Only]
   • AndroidUsbAdapter*    • LibMP / rbx-mp        • PerfAgent (LAB Luau)
   • IosAdapter (planned)  • Headless Chromium     • Local HTTP / Tunnel
   • LocalPcAdapter (opt.)   CalculateTimers
```
*\* `AndroidUsbAdapter` is the v1 primary target. `BridgeServer` is optional (v2+).*

---

## 1. Proposed Tech Stack (For Review)

**Recommended: TypeScript on Node.js (20+ LTS)**

| Criterion | Why TypeScript / Node.js fits well |
|---|---|
| **Cross-platform host** | First-class on Linux, macOS, and Windows with identical tooling. |
| **Single-language full stack** | Shared types across Core Engine, CLI, MCP server, and local Web UI — zero schema drift. |
| **First-class MCP support** | Official `@modelcontextprotocol/sdk` is TypeScript-native. |
| **Process orchestration** | Built-in `child_process` (`spawn`/`execFile`), streams, HTTP/WebSocket, and `AbortSignal` work cleanly for managing `adb`, `scrcpy`, and `ffmpeg`. |
| **Local dev readiness** | Node.js is already installed on this workstation. |
| **Fallback parser synergy** | Headless Chromium (via Playwright if needed) is native in the Node ecosystem. |

### Alternatives Considered (Briefly)

- **Python:** Great for quick scripts and data analysis, weaker for bundling a typed local Web UI + MCP + cross-platform process packaging.
- **Rust / Go:** Produces a single native binary and lower host RAM, but slows down iteration on UI + dump-parser glue + MCP SDK updates. Could still be used later for a hot subprocess if parsing ever became slow.

> **Decision checkpoint:** Confirm TypeScript + Node.js before Phase 1 coding begins.

---

## 2. Core Engine Components

| Component | Responsibility |
|---|---|
| **`DeviceAdapter`** | Platform abstraction for health checks, device metadata, port forwarding, live frame/FPS telemetry, thermal/clock polling, optional video ring buffer, and MicroProfiler HTTP fetch. |
| **`TelemetryCollector`** | Polls the active `DeviceAdapter` on independent intervals (fast loop for FPS/jank, slower 2s loop for thermal/battery/CPU clocks), emits normalized samples, and writes `timeline.jsonl`. |
| **`HitchDetector`** | Evaluates incoming frame samples against configurable thresholds (absolute ms, relative multiplier vs rolling median, consecutive slow frames) and enforces a capture cooldown guard so `:1338` serialization stalls never self-trigger. |
| **`CaptureManager`** | Coordinates atomic hitch bundles: triggers MicroProfiler HTTP capture (`/N`), requests video slice from the rolling buffer (4s pre + 2s post), tags the event with active metadata/flags, and tracks capture latency/errors. |
| **`DumpParser`** | Swappable interface converting a raw `.html` MicroProfiler dump into normalized per-frame metrics (`totalMs`, `cpuMs`, `gpuMs`, `cpuWaitsForGpu`, top CPU scopes). |
| **`HitchClusterer`** | Groups hitch events by primary culprit signature (top widest non-idle CPU scope(s) or GPU-bound tag) so recurring hitches separate cleanly from one-off noise. |
| **`SessionStore`** | Reads/writes immutable session directories under `sessions/` (see [DATA_FORMATS.md](DATA_FORMATS.md)), validates schema versions, and indexes sessions for `sessions` / `diff`. |
| **`DiffEngine`** | Compares two sessions (`baseline` vs `candidate`), checks comparability (graphics mode tags, device match, noise floor, thermal delta), and returns an objective verdict. |
| **`BridgeServer` (v2)** | Optional HTTP/WebSocket relay for the LAB-only `PerfAgent` Luau module (remote A/B toggles, deterministic benchmarks, custom phase labels). Inactive in zero-code v1. |

---

## 3. Pluggable Interfaces

### `DeviceAdapter`

```ts
export interface DeviceAdapter {
  readonly kind: "android-usb" | "ios" | "local-pc";

  listDevices(): Promise<DeviceInfo[]>;
  runDoctorChecks(deviceId: string, options: DoctorOptions): Promise<CheckResult[]>;
  connect(deviceId: string, options: ConnectOptions): Promise<void>;
  disconnect(): Promise<void>;

  // Live zero-code streams
  sampleFrameStats(): Promise<FrameSample | null>;
  sampleThermals(): Promise<ThermalSample | null>;

  // MicroProfiler snapshot endpoint (typically http://localhost:1338/<frames>)
  fetchMicroProfilerDump(frameCount: number, timeoutMs: number): Promise<DumpPayload>;

  // Optional synced gameplay video ring buffer (e.g., scrcpy + ffmpeg)
  startVideoBuffer?(options: VideoOptions): Promise<void>;
  sliceVideoClip?(eventTimeMs: number, preMs: number, postMs: number, outPath: string): Promise<boolean>;
  stopVideoBuffer?(): Promise<void>;
}
```

#### Planned Implementations

| Adapter | Status | Notes |
|---|---|---|
| **`AndroidUsbAdapter`** | **v1 Primary** | Uses `adb`, `adb forward tcp:1338 tcp:1338`, `SurfaceFlinger`/`gfxinfo`, battery/thermal/CPU sysfs, and `scrcpy` + `ffmpeg`. Full details in [ANDROID_PIPELINE.md](ANDROID_PIPELINE.md). |
| **`IosAdapter`** | Planned extension | Uses `:1338` over Wi-Fi or `iproxy` (USB tunnel), with optional device metadata via `libimobiledevice`/`pymobiledevice3`. No `scrcpy` equivalent on iOS (optional screen recording/QuickTime later). |
| **`LocalPcAdapter`** | Future wiggle room | Connects directly to local Roblox client `:1338` plus host OS CPU/GPU/memory metrics. Out of scope for v1, kept clean by the interface. |

### `DumpParser`

```ts
export interface DumpParser {
  readonly name: string;
  isAvailable(): Promise<boolean>;
  parse(htmlPath: string, options?: ParseOptions): Promise<ParsedDump>;
}
```

#### Strategy (Verified in Phase 1)

1. **Primary:** Roblox's official **`LibMP`** (via Lute CLI / WASM bindings) or **`rbx-microprofiler`** CLI — fast, headless, zero browser startup.
2. **Fallback:** Headless Chromium invoking the HTML dump's own embedded `CalculateTimers(GroupInfo, TimerInfo, frame)` function (already proven to decode Roblox's WebAssembly-compressed mobile dumps in practice).

Phase 1 explicitly validates whichever primary parser cleanly handles the current retail Roblox client's `.html` dump format before locking the default.

---

## 4. Planned Directory Layout

```text
rbx-perf/
├── AGENTS.md
├── README.md
├── package.json              # Added in Phase 1
├── tsconfig.json             # Added in Phase 1
├── docs/
│   ├── ARCHITECTURE.md
│   ├── ANDROID_PIPELINE.md
│   ├── CLI_AND_MCP.md
│   ├── DATA_FORMATS.md
│   ├── IN_GAME_BRIDGE.md
│   ├── UI_DESIGN.md
│   └── ROADMAP.md
├── src/
│   ├── core/
│   │   ├── types.ts
│   │   ├── telemetry.ts
│   │   ├── hitch-detector.ts
│   │   ├── capture-manager.ts
│   │   ├── hitch-clusterer.ts
│   │   ├── session-store.ts
│   │   └── diff-engine.ts
│   ├── adapters/
│   │   ├── device-adapter.ts
│   │   └── android-usb/      # v1
│   ├── parsers/
│   │   ├── dump-parser.ts
│   │   ├── libmp-parser.ts
│   │   └── chromium-parser.ts
│   ├── cli/                  # rbxperf command handlers
│   ├── mcp/                  # rbxperf mcp server wrapper
│   ├── bridge/               # v2 optional PerfAgent server
│   └── ui/                   # thin local web server + static frontend
├── luau/                     # v2 optional LAB-only PerfAgent package
├── fixtures/                 # small synthetic/sanitized test fixtures
└── sessions/                 # gitignored local capture artifacts
```
