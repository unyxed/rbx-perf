# PerfAgent (Optional LAB-Only Luau Bridge)

> **Strictly optional and LAB/dev-only.** `rbx-perf` works 100% zero-code-in-game by default. Install `PerfAgent` **only** in isolated LAB places where `HttpService` is enabled and you want:
> - **PC → Mobile live A/B toggles** (flip shadows, particles, lights, water, UI from `rbxperf ui`, `rbxperf toggle`, or an AI agent via MCP).
> - **Custom `debug.profilebegin("PERF:...")` phase labels** inside MicroProfiler dumps.
> - **Client-side `Stats` telemetry** (`RenderCPUFrameTime`, `RenderGPUFrameTime`, memory, graphics quality level).

## Guardrails
- **Zero cost in production:** `PerfAgentServer.server.luau` exits immediately unless the Studio-only attribute `ServerStorage:GetAttribute("PerfAgentBridgeUrl")` is set.
- **Zero idle loops:** `PerfAgentClient.luau` only runs its 5 Hz telemetry timer when a bridge is active.
- **Whitelist only:** Incoming toggle names are ignored unless explicitly registered with `PerfAgent.registerToggle`.

## Setup (LAB Place Only)
1. Copy `PerfAgentClient.luau` into `ReplicatedStorage` (or require it from your LAB bootstrap LocalScript).
2. Copy `PerfAgentServer.server.luau` into `ServerScriptService`.
3. Create a `RemoteEvent` or `UnreliableRemoteEvent` named `PerfAgentEvent` in `ReplicatedStorage`.
4. Start `rbxperf ui`, expose port `4321` temporarily (e.g. `cloudflared tunnel --url http://127.0.0.1:4321`), and set `ServerStorage:SetAttribute("PerfAgentBridgeUrl", "https://<tunnel>/api/bridge/heartbeat")` in the LAB place.

## Example Usage
```luau
local Lighting = game:GetService("Lighting")
local ReplicatedStorage = game:GetService("ReplicatedStorage")
local PerfAgent = require(ReplicatedStorage.PerfAgentClient)

PerfAgent.registerToggle("shadows", true, function(on: boolean)
	Lighting.GlobalShadows = on
end)

PerfAgent.setPhase("Lobby")
PerfAgent.start()
```
