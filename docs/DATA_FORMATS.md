# Data Formats & Session Layout

Every profiling session is stored as an **immutable, self-contained directory** under `sessions/`, organized using **Roblox's own hierarchy (`Experience → Place → Session`)** so captures scale cleanly across multiple games and places:

```text
sessions/
└── sail-me/
    ├── experience.json    # Experience display name, slug, universeId, and place defaults
    └── blue-horizon/
        └── 20261227-143022_battle-smoke/
            ├── meta.json          # Experience/place, device, OS, tags, flags, thresholds, parser
            ├── timeline.jsonl     # Append-only live samples (FPS/frame stats + thermals + markers)
            ├── hitches.json       # Parsed hitch events + recurring-hitch clusters
            ├── summary.json       # Rolled-up session metrics, health flags, and bottlenecks
            ├── captures/
            │   ├── hitch_0001.html
            │   └── hitch_0002.html
            └── clips/
                ├── hitch_0001.mp4
                └── hitch_0002.mp4
```

Existing flat legacy folders (`sessions/<sessionId>/`) remain readable and show up under `unassigned / default`. All CLI and MCP commands resolve `<sessionId>` automatically across both nested and flat layouts.

All timestamps are ISO-8601 UTC strings plus monotonic `tMs` offsets from session start. Unknown or unavailable counters are strictly `null` (never `0` or fabricated values).

`schemaVersion` starts at `"1.0.0"` on all JSON documents so future updates can evolve cleanly.

---

## 1. `meta.json`

```json
{
  "schemaVersion": "1.0.0",
  "sessionId": "20261227-143022_battle-smoke",
  "startedAt": "2026-12-27T14:30:22.410Z",
  "endedAt": "2026-12-27T14:31:22.502Z",
  "adapter": "android-usb",
  "mode": "zero-code",
  "device": {
    "id": "ZY22XXXXX",
    "manufacturer": "motorola",
    "model": "moto g05",
    "androidVersion": "15",
    "ramMb": 4096,
    "refreshRateHz": 60,
    "soc": "MT6769"
  },
  "frameSource": "surfaceflinger-latency",
  "videoEnabled": true,
  "estimatedVideoOffsetMs": 60,
  "tags": ["battle", "arena"],
  "flags": {
    "graphics": "5",
    "graphicsMode": "manual"
  },
  "note": "Baseline before shadow/particle test",
  "config": {
    "hitchMs": 45,
    "relativeSpike": 2.0,
    "cooldownMs": 4000,
    "captureFrames": 120
  },
  "parser": {
    "name": "libmp",
    "version": "unknown"
  }
}
```

---

## 2. `timeline.jsonl`

One JSON object per line, emitted continuously during `watch`:

- **`frame` sample:**
  `{"type":"frame","tMs":1240,"fps":41.2,"frameMsAvg":24.3,"frameMsMax":58.1,"jank":1,"bigJank":0,"source":"surfaceflinger-latency"}`
- **`thermal` sample (every ~2s):**
  `{"type":"thermal","tMs":2000,"batteryTempC":34.6,"batteryPct":78,"charging":true,"cpuFreqMhz":[1800,1800,1400,null]}`
- **`capture` marker:**
  `{"type":"capture","tMs":14320,"hitchId":"hitch_0003","trigger":"auto","fetchDurationMs":218,"framesRequested":120}`
- **`toggle` marker (v2 bridge only):**
  `{"type":"toggle","tMs":30100,"name":"shadows","value":false}`
- **`warning` marker:**
  `{"type":"warning","tMs":45200,"code":"SUPPRESSED_HITCH_COOLDOWN","count":2}`

---

## 3. `hitches.json`

```json
{
  "schemaVersion": "1.0.0",
  "sessionId": "20261227-143022_battle-smoke",
  "hitches": [
    {
      "hitchId": "hitch_0001",
      "tMs": 14320,
      "trigger": "auto",
      "triggerFrameMs": 64.2,
      "dumpPath": "captures/hitch_0001.html",
      "clipPath": "clips/hitch_0001.mp4",
      "fetchDurationMs": 218,
      "parserUsed": "libmp",
      "peakFrame": {
        "frameIndex": 94,
        "totalMs": 62.8,
        "gpuMs": 23.4,
        "cpuWaitsForGpuMs": 4.1,
        "topScopes": [
          { "name": "Replicator_ProcessPackets", "inclusiveMs": 41.2, "selfMs": 39.8 },
          { "name": "ShadowMapSystem::updatePerform", "inclusiveMs": 4.9, "selfMs": 4.7 }
        ],
        "labels": ["PERF:Combat"]
      },
      "signature": "CPU:Replicator_ProcessPackets"
    }
  ],
  "clusters": [
    {
      "signature": "CPU:Replicator_ProcessPackets",
      "count": 11,
      "avgMs": 58.4,
      "p90Ms": 89.2,
      "maxMs": 112.0,
      "severityScore": 459.8,
      "firstSeenMs": 5120,
      "lastSeenMs": 58200,
      "sampleHitchIds": ["hitch_0001", "hitch_0004", "hitch_0009"]
    }
  ]
}
```

---

## 4. `summary.json`

```json
{
  "schemaVersion": "1.0.0",
  "sessionId": "20261227-143022_battle-smoke",
  "durationSec": 60.1,
  "fps": {
    "avg": 39.8,
    "p50": 41.0,
    "p10": 28.4,
    "low1Pct": 19.2
  },
  "frameMs": {
    "avg": 25.1,
    "p90": 35.2,
    "max": 112.0
  },
  "jank": {
    "jankCount": 18,
    "bigJankCount": 3,
    "hitchesCaptured": 14,
    "hitchesSuppressedCooldown": 4
  },
  "profilerTotals": {
    "avgGpuMs": 22.8,
    "avgCpuWaitsForGpuMs": 6.4,
    "likelyBound": "gpu"
  },
  "thermal": {
    "startTempC": 34.2,
    "endTempC": 36.8,
    "deltaTempC": 2.6,
    "throttlingSuspected": false
  },
  "warnings": [],
  "topClusters": [
    { "signature": "CPU:Replicator_ProcessPackets", "count": 11, "avgMs": 58.4, "maxMs": 112.0 }
  ]
}
```

---

## 5. `diff` Output Schema & Verdict Logic

`rbxperf diff <baseline-id> <candidate-id> --json`:

```json
{
  "schemaVersion": "1.0.0",
  "baselineId": "20261227-143022_battle-baseline",
  "candidateId": "20261227-144510_battle-after-fix",
  "verdict": "IMPROVED",
  "reasons": [
    "1% low FPS rose +8.1 (19.2 -> 27.3), above noise threshold (3.0).",
    "Replicator_ProcessPackets hitches dropped 11 -> 1.",
    "Thermal delta remained within tolerance (+1.4C)."
  ],
  "deltas": {
    "fpsAvg": 4.9,
    "fpsLow1Pct": 8.1,
    "gpuMsAvg": -2.1,
    "jankCount": -12,
    "hitchCount": -10,
    "startTempDiffC": 0.9,
    "endTempDiffC": 1.4
  },
  "comparability": {
    "sameDevice": true,
    "graphicsFlagMatch": true,
    "autoGraphicsDetected": false,
    "thermalDriftExceeded": false
  },
  "clusterChanges": [
    { "signature": "CPU:Replicator_ProcessPackets", "baselineCount": 11, "candidateCount": 1, "deltaCount": -10 }
  ]
}
```

### Verdict Decision Order

1. **`INCONCLUSIVE_MISMATCH`** — different device models, or mismatched `graphics` flags, or `graphicsMode: "auto"` detected on either session.
2. **`INCONCLUSIVE_THERMAL`** — battery temperature delta between sessions exceeds `--max-temp-delta` (default `3.0°C`) or throttling is suspected in only one session.
3. **`IMPROVED`** — meaningful positive shift exceeding `--min-fps-delta` / `--min-pct-delta` (avg FPS, 1% low, or GPU ms) with no significant regression on the others.
4. **`REGRESSED`** — meaningful negative shift exceeding thresholds.
5. **`NO_CHANGE`** — all deltas fall inside the noise floor.
