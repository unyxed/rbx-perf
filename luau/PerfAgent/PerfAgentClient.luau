--!strict
-- PerfAgentClient.luau (Optional LAB-only client module for rbx-perf)
-- Zero idle cost unless PerfAgent.start() is explicitly called in a LAB place.

local ReplicatedStorage = game:GetService("ReplicatedStorage")
local Stats = game:GetService("Stats")
local UserGameSettings = UserSettings():GetService("UserGameSettings")

local PerfAgent = {}

type ToggleEntry = {
	value: boolean | string | number,
	callback: (value: any) -> (),
}

local toggles: { [string]: ToggleEntry } = {}
local activePhase: string? = nil
local running = false
local pendingAcks: { { id: string, ok: boolean, error: string? } } = {}

function PerfAgent.registerToggle(
	name: string,
	initialValue: boolean | string | number,
	callback: (value: any) -> ()
)
	toggles[name] = { value = initialValue, callback = callback }
end

function PerfAgent.setPhase(phase: string?)
	activePhase = phase
end

local function snapshotToggles(): { [string]: boolean | string | number }
	local out: { [string]: boolean | string | number } = {}
	for name, entry in toggles do
		out[name] = entry.value
	end
	return out
end

local function applyCommand(cmd: any)
	if type(cmd) ~= "table" or cmd.type ~= "toggle" or type(cmd.id) ~= "string" then
		return
	end
	local entry = toggles[cmd.name]
	if not entry then
		table.insert(pendingAcks, { id = cmd.id, ok = false, error = "Unregistered toggle: " .. tostring(cmd.name) })
		return
	end

	local ok, err = pcall(entry.callback, cmd.value)
	if ok then
		entry.value = cmd.value
		table.insert(pendingAcks, { id = cmd.id, ok = true })
	else
		table.insert(pendingAcks, { id = cmd.id, ok = false, error = tostring(err) })
	end
end

function PerfAgent.start(intervalSec: number?)
	if running then
		return
	end
	local remote = ReplicatedStorage:FindFirstChild("PerfAgentEvent")
	if not remote or not (remote:IsA("RemoteEvent") or remote:IsA("UnreliableRemoteEvent")) then
		warn("[PerfAgent] Missing ReplicatedStorage.PerfAgentEvent — bridge disabled.")
		return
	end

	running = true
	local dt = math.max(0.1, intervalSec or 0.2)

	if remote:IsA("RemoteEvent") then
		remote.OnClientEvent:Connect(function(commands)
			if type(commands) == "table" then
				for _, cmd in commands do
					applyCommand(cmd)
				end
			end
		end)
	end

	task.spawn(function()
		while running do
			if activePhase then
				debug.profilebegin("PERF:" .. activePhase)
				debug.profileend()
			end

			local acks = table.clone(pendingAcks)
			table.clear(pendingAcks)

			local payload = {
				toggles = snapshotToggles(),
				stats = {
					renderCpuMs = Stats.RenderCPUFrameTime * 1000,
					renderGpuMs = Stats.RenderGPUFrameTime * 1000,
					memoryMb = Stats:GetTotalMemoryUsageMb(),
					dataReceiveKbps = Stats.DataReceiveKbps,
					graphicsQuality = UserGameSettings.SavedQualityLevel.Value,
					phase = activePhase,
				},
				acks = acks,
			}

			if remote:IsA("RemoteEvent") then
				remote:FireServer(payload)
			end
			task.wait(dt)
		end
	end)
end

function PerfAgent.stop()
	running = false
end

return PerfAgent
