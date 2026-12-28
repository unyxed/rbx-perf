import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { auditSession } from "../src/core/audit-service.js";
import { importMicroProfilerDump } from "../src/core/import-service.js";
import { buildRamGauges, compareMemorySnapshots } from "../src/core/memory-service.js";
import { PresetStore } from "../src/core/presets.js";
import { SessionStore } from "../src/core/session-store.js";
import { SCHEMA_VERSION, type MemorySnapshot } from "../src/core/types.js";
import { ParserRegistry } from "../src/parsers/dump-parser.js";
import { LibMpParser } from "../src/parsers/libmp-parser.js";

function makeMem(overrides: Partial<MemorySnapshot>): MemorySnapshot {
  return {
    capturedAt: null,
    processUsedMb: 1200,
    processFreeMb: 1800,
    microprofilerBufferMb: 100,
    gameAppEstimatedMb: 1100,
    gpuTotalMb: 300,
    cpuTrackedMb: 50,
    experienceScriptMb: 14,
    coreScriptMb: 60,
    instanceCount: 50000,
    partCount: 2000,
    ownershipSummary: {
      gameControllableMb: 154,
      robloxTrackedMb: 0,
      observerBufferMb: 100,
      untrackedOsDriverMb: 946,
    },
    categories: [
      {
        path: "memorygpu/render/texture/asset",
        label: "3D Asset Textures",
        group: "gpu",
        ownership: "game",
        bytes: 140 * 1024 * 1024,
        mb: 140,
        sharePct: 50,
        description: "",
        checkFirst: "",
      },
      {
        path: "script/experience/default/total_bytes",
        label: "Your Experience Luau Heap",
        group: "scripts",
        ownership: "game",
        bytes: 14 * 1024 * 1024,
        mb: 14,
        sharePct: 5,
        description: "",
        checkFirst: "",
      },
    ],
    allocations: {
      perFrameCounts: [2, 5, 3],
      totalAllocCount: 10,
      peakAllocCount: 5,
      peakAllocFrameIndex: 1,
    },
    topAllocScopes: [],
    ...overrides,
  };
}

describe("Memory Treemap, Leak Diff, Asset Census, and Server Mode", () => {
  let tempDir: string;
  let store: SessionStore;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "rbx-perf-mem-"));
    store = new SessionStore(tempDir);
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("computes Android RAM crash-zone gauges accurately", () => {
    const gauges = buildRamGauges(1600);
    expect(gauges.find((g) => g.tierMb === 2048)?.status).toBe("danger");
    expect(gauges.find((g) => g.tierMb === 3072)?.status).toBe("warn");
    expect(gauges.find((g) => g.tierMb === 4096)?.status).toBe("safe");
  });

  it("detects suspected Luau heap / instance leaks in compareMemorySnapshots", () => {
    const base = makeMem({});
    const leaked = makeMem({
      processUsedMb: 1290,
      experienceScriptMb: 42,
      instanceCount: 56000,
      categories: [
        base.categories[0]!,
        { ...base.categories[1]!, mb: 42, bytes: 42 * 1024 * 1024 },
      ],
    });
    const report = compareMemorySnapshots("s1", base, "s2", leaked);
    expect(report.verdict).toBe("LEAK_SUSPECTED");
    expect(report.deltas.experienceScriptMb).toBe(28);
    expect(report.deltas.instanceCount).toBe(6000);

    const stable = compareMemorySnapshots("s1", base, "s2", makeMem({ processUsedMb: 1205 }));
    expect(stable.verdict).toBe("STABLE");
  });

  it("persists and reads Studio asset-ID census JSON", async () => {
    await store.createSession({
      schemaVersion: SCHEMA_VERSION,
      sessionId: "census-s1",
      startedAt: "2026-12-28T10:00:00.000Z",
      endedAt: null,
      adapter: "android-usb",
      mode: "zero-code",
      device: { id: "D1", manufacturer: "samsung", model: "SM-A336E", androidVersion: "16", ramMb: 7399, refreshRateHz: 90, soc: "s5e8825" },
      frameSource: null,
      videoEnabled: false,
      estimatedVideoOffsetMs: null,
      tags: [],
      flags: {},
      note: null,
      config: { hitchMs: 45, relativeSpike: 2, cooldownMs: 4000, captureFrames: 60 },
      parser: { name: "libmp", version: "1.1" },
    });

    await store.saveAssetCensus("census-s1", {
      schemaVersion: SCHEMA_VERSION,
      source: "studio-command-bar",
      note: "Studio ref",
      capturedAt: "2026-12-28T10:00:00.000Z",
      assets: [
        { assetId: "rbxassetid://123456", kind: "texture", count: 14, samplePath: "Workspace.Ship.Hull" },
      ],
    });

    const loaded = await store.readAssetCensus("census-s1");
    expect(loaded?.assets).toHaveLength(1);
    expect(loaded?.assets[0]?.assetId).toBe("rbxassetid://123456");
  });

  it("auto-routes a placeId to its registered Experience and Place", async () => {
    await store.upsertExperience({ name: "Sail Me!", universeId: "10335163811" });
    await store.upsertPlace("sail-me", {
      name: "Lobby",
      placeId: "124159981366805",
    });

    const match = await store.findPlaceByPlaceId("124159981366805");
    expect(match).toEqual({ experience: "sail-me", place: "lobby" });
    expect(await store.findPlaceByPlaceId("999999")).toBeNull();
  });

  const realDump = resolve("sessions/20261227-122047_validation/captures/hitch_0001.html");
  it.skipIf(!existsSync(realDump))(
    "extracts exact non-double-counted memory counters from the real Galaxy A33 LibMP 1.1 dump",
    async () => {
      const parser = new LibMpParser();
      const parsed = await parser.parse(realDump);
      const mem = parsed.memory!;
      expect(mem).toBeTruthy();
      expect(mem.gpuTotalMb).toBeGreaterThan(350);
      expect(mem.microprofilerBufferMb).toBeGreaterThan(100);
      expect(mem.experienceScriptMb).toBeGreaterThan(10);
      expect(mem.instanceCount).toBeGreaterThan(50000);
      expect(mem.allocations.perFrameCounts.length).toBeGreaterThan(10);

      // Ensure parent rollups and duplicate Vulkan pools are excluded
      const paths = new Set(mem.categories.map((c) => c.path));
      expect(paths.has("memory/total")).toBe(false);
      expect(paths.has("memorygpu/total")).toBe(false);
      expect(paths.has("memorygpu/vulkan/deviceMemory")).toBe(false);
      expect(paths.has("microprofiler/memory_used_bytes")).toBe(false);
      expect(paths.has("memorygpu/render/texture/asset")).toBe(true);

      // Verify 4-bucket ownership split sums cleanly to processUsedMb
      const own = mem.ownershipSummary;
      expect(own.gameControllableMb).toBeGreaterThan(250);
      expect(own.robloxTrackedMb).toBeGreaterThan(180);
      expect(own.observerBufferMb).toBeGreaterThan(100);
      expect(own.untrackedOsDriverMb).not.toBeNull();
      const bucketSum =
        own.gameControllableMb +
        own.robloxTrackedMb +
        own.observerBufferMb +
        (own.untrackedOsDriverMb ?? 0);
      expect(Math.abs(bucketSum - (mem.processUsedMb ?? 0))).toBeLessThan(0.5);

      // Verify LibMP metadata auto-detection & per-scope X-Ray memory allocations
      expect(parsed.dumpMeta?.placeId).toBe("124159981366805");
      expect(parsed.dumpMeta?.build).toBe("client");
      expect(mem.topAllocScopes.length).toBeGreaterThan(0);
      const lightingScope = mem.topAllocScopes.find((s) => s.name === "lightingUploadChunk");
      expect(lightingScope).toBeTruthy();
      expect(lightingScope?.selfAllocBytes ?? 0).toBeGreaterThan(0);

      // Verify server dump import + server-60hz preset works cleanly end-to-end
      const html = await readFile(realDump, "utf8");
      const imported = await importMicroProfilerDump(
        store,
        new ParserRegistry([parser]),
        html,
        { role: "server", experience: "sail-me", place: "arena" },
      );
      expect(imported.flags.role).toBe("server");
      const presets = new PresetStore(tempDir);
      const serverPreset = await presets.getPreset("server-60hz");
      const audit = await auditSession(store, imported.sessionId, serverPreset);
      expect(audit.preset.slug).toBe("server-60hz");
    },
  );
});
