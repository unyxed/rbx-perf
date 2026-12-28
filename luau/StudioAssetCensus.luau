--!strict
-- StudioAssetCensus.luau
-- Paste into the Roblox Studio Command Bar to export a JSON inventory of unique
-- rbxassetid:// references (textures, meshes, sounds, animations, scripts) for
-- import into rbx-perf (`rbxperf import-assets <session-id> census.json` or UI).
--
-- IMPORTANT: Studio gives asset counts & IDs; actual mobile VRAM is lower for
-- streamed/compressed 3D textures (ASTC/ETC2) and full-size for 2D UI/Sky/Terrain.

local HttpService = game:GetService("HttpService")

local buckets: { [string]: { assetId: string, kind: string, count: number, samplePath: string } } = {}

local function record(kind: string, id: string, inst: Instance)
	if id == "" or id == "rbxassetid://0" then
		return
	end
	local key = kind .. ":" .. id
	local entry = buckets[key]
	if entry then
		entry.count += 1
	else
		buckets[key] = {
			assetId = id,
			kind = kind,
			count = 1,
			samplePath = inst:GetFullName(),
		}
	end
end

local roots = { workspace, game:GetService("ReplicatedStorage"), game:GetService("StarterGui") }
for _, root in roots do
	for _, inst in root:GetDescendants() do
		if inst:IsA("MeshPart") then
			record("mesh", inst.MeshId, inst)
			record("texture", inst.TextureID, inst)
		elseif inst:IsA("SurfaceAppearance") then
			record("texture", inst.ColorMap, inst)
			record("texture", inst.NormalMap, inst)
			record("texture", inst.RoughnessMap, inst)
			record("texture", inst.MetalnessMap, inst)
		elseif inst:IsA("Decal") or inst:IsA("Texture") then
			record("texture", inst.Texture, inst)
		elseif inst:IsA("ImageLabel") or inst:IsA("ImageButton") then
			record("texture", inst.Image, inst)
		elseif inst:IsA("Sound") then
			record("sound", inst.SoundId, inst)
		elseif inst:IsA("Animation") then
			record("animation", inst.AnimationId, inst)
		elseif inst:IsA("LuaSourceContainer") then
			record("script", inst:GetFullName(), inst)
		end
	end
end

local assets = {}
for _, entry in buckets do
	table.insert(assets, entry)
end
table.sort(assets, function(a, b)
	return a.count > b.count
end)

local doc = {
	schemaVersion = "1.0.0",
	source = "studio-command-bar",
	note = "Studio asset ID census. Mobile compresses/streams 3D textures; 2D UI, Sky, and Terrain load in full.",
	capturedAt = os.date("!%Y-%m-%dT%H:%M:%SZ"),
	assets = assets,
}

print(HttpService:JSONEncode(doc))
