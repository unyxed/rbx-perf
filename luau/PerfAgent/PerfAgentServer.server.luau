--!strict
-- PerfAgentServer.server.luau (Optional LAB-only server relay for rbx-perf)
-- Exits immediately with zero cost unless ServerStorage attribute "PerfAgentBridgeUrl" is set.

local HttpService = game:GetService("HttpService")
local Players = game:GetService("Players")
local ReplicatedStorage = game:GetService("ReplicatedStorage")
local ServerStorage = game:GetService("ServerStorage")
local Stats = game:GetService("Stats")

local bridgeUrl = ServerStorage:GetAttribute("PerfAgentBridgeUrl")
if type(bridgeUrl) ~= "string" or bridgeUrl == "" then
	return
end

local remote = ReplicatedStorage:FindFirstChild("PerfAgentEvent")
if not remote or not remote:IsA("RemoteEvent") then
	warn("[PerfAgent] ReplicatedStorage.PerfAgentEvent (RemoteEvent) not found.")
	return
end

remote.OnServerEvent:Connect(function(player: Player, payload: any)
	if type(payload) ~= "table" then
		return
	end

	payload.clientId = tostring(player.UserId)
	payload.placeId = tostring(game.PlaceId)
	payload.stats = type(payload.stats) == "table" and payload.stats or {}
	payload.stats.serverMemoryMb = Stats:GetTotalMemoryUsageMb()
	payload.stats.physicsFps = workspace:GetRealPhysicsFPS()
	payload.stats.dataSendKbps = Stats.DataSendKbps
	payload.stats.playerCount = #Players:GetPlayers()

	local ok, encoded = pcall(HttpService.JSONEncode, HttpService, payload)
	if not ok then
		return
	end

	local reqOk, response = pcall(HttpService.PostAsync, HttpService, bridgeUrl, encoded, Enum.HttpContentType.ApplicationJson)
	if not reqOk then
		return
	end

	local decOk, decoded = pcall(HttpService.JSONDecode, HttpService, response)
	if decOk and type(decoded) == "table" and type(decoded.commands) == "table" and #decoded.commands > 0 then
		remote:FireClient(player, decoded.commands)
	end
end)
