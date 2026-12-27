# Optional In-Game Bridge (`PerfAgent`) — v2 Design

> **Strictly optional and opt-in.** v1 works 100% zero-code-in-game. This bridge is designed only for **LAB / dev places** when you want capabilities that retail external OS monitoring cannot provide: **PC→mobile remote A/B toggles**, **automated deterministic benchmarks**, and **custom game-phase labels**.

---

## 1. Goals & Strict Guardrails

| Guardrail | Requirement |
|---|---|
| **Zero production impact** | Gated behind a team/LAB flag (e.g. `PlaceRules` or Studio/team check). Real players never load or run it. |
| **Zero idle cost** | No `RunService` loop runs unless an active dev bridge session is attached. |
| **Minimal runtime footprint** | No heavy allocations, no per-frame instance creation, tiny batched payloads (~200 bytes every 200 ms only while attached). |
| **No secrets in scripts** | Bridge URL / session token are supplied dynamically via dev-only config or prompt, never hardcoded in git. |
| **Opt-in per game** | Lives in `luau/` inside `rbx-perf`; projects pull it in only into LAB places. |

---

## 2. What It Unlocks

### A. PC → Mobile Remote A/B Toggles
Since mobile MicroProfiler cannot expose per-pass GPU timers on retail APKs, the fastest way to isolate GPU cost is flipping features on/off while watching live GPU ms.

Instead of tapping tiny UI menus on a phone, a LAB place registers toggles once:

```luau
local PerfAgent = require(ReplicatedStorage.PerfAgent)

PerfAgent.registerToggle("shadows", function(on: boolean)
    Lighting.GlobalShadows = on
end)

PerfAgent.registerToggle("particles", function(on: boolean)
    -- Toggle registered ambient emitters/beams
end)

PerfAgent.registerToggle("lights", function(on: boolean)
    -- Toggle non-essential Light instances
end)

PerfAgent.registerToggle("water", function(on: boolean)
    -- Swap water mode / quality
end)
```

From your PC, either **you** (in `rbxperf ui`) or an **AI agent** (`rbxperf toggle shadows off`) flips the switch on the live phone immediately, and `rbx-perf` stamps a `toggle` marker into `timeline.jsonl`.

### B. Automated Deterministic Benchmarks
`PerfAgent` can register named benchmark routines (e.g., fixed camera flythrough or quiet-scene sweep) and execute the AAA baseline sandwich:
1. Capture **baseline start** (e.g., 10s, fixed camera).
2. Apply one toggle/flag and capture **test window** (10s).
3. Restore defaults and capture **baseline end** (10s).
4. Compare end vs start baseline — automatically flag `INCONCLUSIVE_THERMAL` if the phone warmed up and drifted.

### C. Self-Describing MicroProfiler Labels
Stamp lightweight `debug.profilebegin("PERF:<phase>")` / `debug.profileend()` tags during matches (e.g., `Lobby`, `Intro`, `Combat`, `MatchEnd`) so `DumpParser` automatically labels every hitch with what the game was doing.

### D. Fine-Grained Client Stats (Optional Supplement)
Alongside Android's external `SurfaceFlinger` metrics, `PerfAgent` can stream:
- `Stats.RenderCPUFrameTime` / `Stats.RenderGPUFrameTime` *(note: undocumented engine units — compare relative values between readings only)*
- `Stats:GetTotalMemoryUsageMb()` and `Stats.DataReceiveKbps`
- Client graphics quality level (detects accidental `Auto` mode!)

---

## 3. Transport Design

```text
[Phone: Roblox Client]
  LocalScript (PerfAgentClient)
    │  UnreliableRemoteEvent (batched ~5 Hz while attached)
    ▼
[Roblox Server]
  Script (PerfAgentServer)
    │  HttpService:PostAsync (HTTPS)
    ▼
[Local PC: rbx-perf BridgeServer]
  Exposed temporarily via Cloudflare Quick Tunnel (or user-provided HTTPS tunnel)
  Response body piggybacks pending commands:
    { "toggles": [{ "name": "shadows", "value": false }], "bench": null }
```

### Why Piggybacked Commands?
- Roblox servers cannot accept inbound connections from your PC.
- Piggybacking PC→mobile toggle commands onto the 200 ms HTTP telemetry response gives near-instant responsiveness (~200–400 ms round-trip) with zero extra polling loops or open WebSockets.
- **Safety note:** Only enable `PerfAgentServer` in isolated LAB places with `HttpService` allowed; validate all incoming toggle names against the registered whitelist on the client.

---

## 4. What `rbxperf` CLI / MCP Sees

- `perf_list_toggles` / `rbxperf toggle --list` → queries registered toggle names and current states from `BridgeServer`.
- `perf_set_toggle` / `rbxperf toggle <name> <on|off|value>` → queues command, waits for client ack, records marker in `timeline.jsonl`.
- If no `PerfAgent` session is connected, these commands fail clearly with `BRIDGE_NOT_CONNECTED` and never affect zero-code mode.
