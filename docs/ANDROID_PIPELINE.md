# Android over USB Pipeline (v1 — 100% Zero-Code)

This document specifies how `AndroidUsbAdapter` profiles any retail Roblox experience on Android phones and tablets **without adding any scripts, remotes, or network calls inside Roblox**.

---

## 1. Prerequisites & Pre-Flight (`rbxperf doctor`)

Before any profiling session starts, `rbxperf doctor` validates every link in the chain and returns structured pass/warn/fail results (plus exact OS-specific install commands for Linux, macOS, and Windows).

| Check | What it verifies | Severity if failed |
|---|---|---|
| `adb.installed` | `adb` binary found and reports version | **FAIL** (required) |
| `adb.device` | Exactly one USB device connected (or `--device <serial>` specified) and status is `device` (not `unauthorized` / `offline`) | **FAIL** (required) |
| `device.info` | Reads model, manufacturer, SoC/hardware, Android version, total RAM, display refresh rate | INFO |
| `device.roblox` | Checks if `com.roblox.client` is installed and currently running (captures PID if active) | **WARN** (required for capture) |
| `device.battery_temp` | Reads battery/thermal temperature. `<38°C` PASS · `38–42°C` WARN (cooling recommended) · `>42°C` WARN/HIGH (likely throttling) | **WARN** |
| `adb.forward_1338` | Runs `adb forward tcp:1338 tcp:1338` and confirms active forward mapping | **FAIL** (required for dumps) |
| `microprofiler.reachable` | HTTP GET `http://localhost:1338/1` with short timeout; verifies HTTP 200 and HTML payload | **WARN / FAIL** (means Roblox Settings → MicroProfiler is OFF) |
| `scrcpy.installed` | `scrcpy` binary found (optional if `--no-video`) | **WARN** |
| `ffmpeg.installed` | `ffmpeg` binary found for rolling buffer slicing (optional if `--no-video`) | **WARN** |
| `parser.available` | Checks primary (`LibMP` / `rbx-microprofiler`) and fallback (headless Chromium) availability | **WARN** |

### OS-Specific Install Hints Emitted by `doctor`

- **Linux:** `adb` (`android-tools` / `android-platform-tools`), `scrcpy`, `ffmpeg` via distro package manager (e.g., `pacman`, `apt`, `dnf`). Note udev rules if device shows `no permissions`.
- **macOS:** `brew install android-platform-tools scrcpy ffmpeg`
- **Windows:** `winget` / `scoop` packages for Platform Tools, `scrcpy`, and `ffmpeg`

### Manual Step Required on Phone (Once per Session)

1. Enable **USB Debugging** on the Android device and trust the host computer.
2. Open Roblox → Settings → toggle **MicroProfiler** to **On** (this starts Roblox's built-in HTTP server on device port `1338`).

Everything else is automated by `rbxperf`.

---

## 2. External Live FPS & Jank Stream (Zero Luau Cost)

Because `com.roblox.client` is a non-debuggable release APK, we monitor frame pacing from Android's display compositor over `adb` — the same OS-level mechanism used by black-box tools like PerfDog and GameBench:

- **Primary source:** `adb shell dumpsys SurfaceFlinger --latency <roblox-layer>` (or `dumpsys gfxinfo com.roblox.client framestats` where supported by the Android version).
- **Important Phase 1 verification:** Android layer names and `gfxinfo` availability vary by OEM/Android version (especially Vulkan vs OpenGL ES surfaces on budget phones like Motorola/Oppo/Infinix). `AndroidUsbAdapter` will auto-detect the active Roblox SurfaceFlinger layer (or fall back cleanly across strategies) and report the chosen source in `meta.json`.
- **Computed metrics:**
  - Rolling FPS (`avg`, `p50`, `p10`, `1% low`)
  - Frame time deltas (`dt` in ms)
  - `jank` count (frame exceeds expected vsync interval substantially) and `bigJank` count (e.g., `>125 ms`)
- **Observer overhead:** ~0.1–0.5% CPU, 0 ms Luau, 0 bytes over Roblox networking.

---

## 3. Thermal & CPU Clock Monitoring

Mobile phones throttle heavily during 10–15 minute play sessions. A slower run at minute 12 is often heat, not code.

Every `2000 ms` (configurable), `AndroidUsbAdapter` polls over `adb`:
- Battery temperature (`dumpsys battery` → `temperature` in tenths of °C)
- Optional thermal zones (`/sys/class/thermal/thermal_zone*/temp`, best-effort)
- Optional CPU core current frequencies (`/sys/devices/system/cpu/cpu*/cpufreq/scaling_cur_freq`, best-effort)
- Battery level and charging state (USB charging itself adds heat — recorded in `meta.json`)

Unreadable sysfs nodes on locked OEM kernels are recorded as `null`, never fabricated or treated as fatal errors.

---

## 4. Hitch-Triggered MicroProfiler Auto-Capture

Roblox's `:1338` endpoint is **not a stream**; each HTTP GET returns the last `N` frames already stored in the client's ring buffer as a self-contained HTML file:

```text
http://localhost:1338/<frame_count>    (e.g., /120 ≈ last 2–4 seconds)
```

### Trigger Flow

1. `HitchDetector` sees an external frame spike exceeding threshold (default: `--hitch-ms 45`, or configurable relative spike `> 2.0×` rolling median, or manual trigger via CLI/UI/hotkey).
2. `CaptureManager` immediately checks the cooldown timer (default: `4000 ms`).
   - If inside cooldown: increments `suppressedHitchCount` on the timeline and skips dumping (prevents capture storms).
   - Otherwise: records the trigger timestamp and fetches `http://localhost:1338/120` over the USB `adb forward` tunnel.
3. Because `/120` reads backwards from Roblox's ring buffer, the exact hitch frame that *just* occurred is already inside the dump — no human reaction delay and no 30-second mismatch.
4. `CaptureManager` records `fetchDurationMs` and marks the capture-boundary timestamp so the brief serialization stall caused by `:1338` is excluded from future hitch triggers.
5. Simultaneously requests a **6-second video clip** (4s before trigger + 2s after) from the rolling video buffer.
6. Runs `DumpParser` on the saved `.html` file and updates `hitches.json` + `summary.json` incrementally.

### Measured USB Benchmarks (Samsung SM-A336E, Android 16, Sail Me! Lobby)

| Frames Requested | Payload Size | Transfer Time | Notes |
|---|---|---|---|
| **`/60`** *(default)* | **3.21 MB** | **2.10 s** | Recommended default for hitch auto-captures |
| `/120` | 6.15 MB | 4.17 s | Good for wider context when triggered manually |
| `/300` | 15.81 MB | 9.39 s | Heavy; avoid for rapid auto-capture |

### Android 16 `SurfaceFlinger --latency` Notes (Verified)
- `dumpsys SurfaceFlinger --list` outputs `RequestedLayerState{<hex> SurfaceView[com.roblox.client/...]@0(BLAST)#<id> ...}`.
- The **hex prefix** (`<hex> `) is required when querying `--latency` on Android 16 (short name returns empty), and parentheses `(BLAST)` must be quoted inside `adb shell`.
- `dumpsys gfxinfo com.roblox.client` only counts Android's UI layer, not Roblox's 3D `SurfaceView` — use `SurfaceFlinger --latency` on the BLAST layer.

### Real Dump Format (Verified)
Modern retail Roblox mobile captures wrap a **LibMP 1.1** binary/encoded block inside an HTML comment followed by `libmp.js`, `tools.js`, and `viewer.js` `<script>` tags. `rbx-perf` vendors LibMP 1.1 locally (`vendor/libmp/1.1/`) to decode captures deterministically in Node.js without launching a browser.

---

## 5. Synced Gameplay Video (`scrcpy` + `ffmpeg`)

- `scrcpy` captures the phone screen using the phone's hardware H.264 encoder (~1–2% overhead).
- A lightweight PC-side pipeline buffers the last **30 seconds** as rolling segmented clips (e.g., 1-second or 2-second MKV/MP4 segments in a temp ring folder) via `ffmpeg` stream copy (no re-encoding on PC).
- On hitch capture, `ffmpeg` concatenates/trims the matching **4s pre + 2s post** window into `sessions/<id>/clips/hitch_<nnnn>.mp4`.
- **Optional `--no-video` mode:** skips `scrcpy` and `ffmpeg` completely for ultra-lightweight automated runs or headless agents.
- **Timestamp alignment note:** `scrcpy` introduces a small encoding/display latency (typically ~30–100 ms). The tool records the estimated offset in `meta.json` and keeps a generous 4s pre / 2s post window so the visual event is always clearly visible.

---

## 6. Parsing & Recurring-Hitch Clustering

For each captured `.html` dump, `DumpParser` extracts:
- Per-frame total duration (`frameEnd - frameStart`), `gpuTimeMs`, `cpuWaitsForGpuMs`.
- Top N widest CPU scopes (self/inclusive time) per frame, filtered to exclude pure idle/wait timers when determining the culprit.
- Custom `debug.profilebegin(...)` labels present in the frame (so even without the v2 bridge, existing game labels appear automatically).

`HitchClusterer` groups hitches by **culprit signature**:
- Example signatures:
  - `CPU:Replicator_ProcessPackets`
  - `CPU:ShadowMapSystem::updatePerform`
  - `CPU:Script_ShipMotionClient`
  - `GPU:bound` (when `gpuTimeMs` dominates and `cpuWaitsForGpuMs` is high)
- Clusters track: `count`, `avgMs`, `p90Ms`, `maxMs`, first/last seen timestamps, and sample hitch IDs.
- Clusters are ranked by **severity score** (`count × excessMsAboveTarget`) so recurring real bugs float straight to the top while one-off blips stay visible at the bottom.

---

## 7. Honest Platform Boundaries

| Limitation | Why | Workaround in `rbx-perf` |
|---|---|---|
| **No per-pass GPU breakdown** | Retail Roblox APK is non-debuggable (`android:debuggable="false"`), blocking RenderDoc, AGI, and Snapdragon Profiler. Mobile MicroProfiler emits only total `gpuTimeMs` per frame. | Rank GPU cost via A/B feature toggles — manually tagged in v1 (`--flag shadows=off`), or remotely toggled from PC in v2 ([IN_GAME_BRIDGE.md](IN_GAME_BRIDGE.md)). |
| **No live continuous flame-graph stream** | Roblox's `:1338` server only exposes pull-based snapshot dumps, not a push stream like Unity Profiler or Unreal Insights. | Combine continuous external `SurfaceFlinger` telemetry with automatic hitch-triggered `:1338/120` snapshots + cooldown guard. |
| **Capture stall on dump fetch** | Serializing a large `/300` dump briefly taxes the phone. | Default to `/120`, enforce 4s cooldown, mark capture boundaries, and measure actual stall cost in Phase 1. |
| **Auto graphics ruins comparisons** | Roblox's Automatic graphics mode changes quality dynamically mid-session. | Remind user in `doctor`/docs to set Graphics Mode **Manual** and tag `--flag graphics=<N>`. |
| **No remote game-state control in v1** | Zero-code mode cannot call Luau functions inside Roblox. | Optional LAB-only `PerfAgent` bridge in v2 ([IN_GAME_BRIDGE.md](IN_GAME_BRIDGE.md)). |
