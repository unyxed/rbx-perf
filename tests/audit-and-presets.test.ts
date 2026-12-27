import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { auditSession } from "../src/core/audit-service.js";
import { BUILTIN_PRESETS, PresetStore } from "../src/core/presets.js";
import { listAllScopeDocUrls, lookupScope, ROBLOX_DOCS } from "../src/core/scope-kb.js";
import { SessionStore } from "../src/core/session-store.js";
import { SCHEMA_VERSION } from "../src/core/types.js";

describe("PresetStore", () => {
  let tempDir: string;
  let presets: PresetStore;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "rbx-perf-presets-"));
    presets = new PresetStore(tempDir);
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("lists built-in presets and supports custom preset CRUD", async () => {
    const initial = await presets.listPresets();
    expect(initial.map((p) => p.slug)).toEqual(BUILTIN_PRESETS.map((p) => p.slug));

    const created = await presets.upsertPreset({
      name: "Budget Arena 40",
      minFpsAvg: 40,
      minFpsLow1Pct: 28,
      maxGpuMs: 18,
      maxHitchMs: 45,
    });
    expect(created.slug).toBe("budget-arena-40");
    expect(created.builtin).toBe(false);

    const fetched = await presets.getPreset("budget-arena-40");
    expect(fetched.minFpsAvg).toBe(40);

    await expect(presets.deletePreset("low-end-mobile")).rejects.toThrow(/built-in/i);
    await expect(
      presets.upsertPreset({ name: "low-end-mobile", minFpsAvg: 10, minFpsLow1Pct: 10, maxGpuMs: 50, maxHitchMs: 100 }),
    ).rejects.toThrow(/built-in/i);

    expect(await presets.deletePreset("budget-arena-40")).toBe(true);
    expect(await presets.deletePreset("budget-arena-40")).toBe(false);
  });
});

describe("lookupScope", () => {
  it("matches exact and prefix Roblox MicroProfiler scopes with verified docs URLs", () => {
    const present = lookupScope("queuePresent");
    expect(present.matched).toBe(true);
    expect(present.category).toBe("GPU / Present");
    expect(present.docsUrl).toContain("https://create.roblox.com/docs/performance-optimization/");

    const light = lookupScope("lightingUpdateChunkLocal");
    expect(light.matched).toBe(true);
    expect(light.category).toBe("Lighting / Shadows");

    const script = lookupScope("Script_ShipMotionClient");
    expect(script.matched).toBe(true);
    expect(script.category).toBe("Luau Scripts");

    const unknown = lookupScope("MyTotallyCustomScope");
    expect(unknown.matched).toBe(false);
    expect(unknown.category).toBe("Custom / Engine");
    expect(unknown.docsUrl).toBe(ROBLOX_DOCS.tagTable);
  });

  it("uses only verified ROBLOX_DOCS URLs and never points to /tag-reference", () => {
    const allowed = new Set<string>(Object.values(ROBLOX_DOCS));
    for (const url of listAllScopeDocUrls()) {
      expect(url).not.toContain("/tag-reference");
      expect(allowed.has(url)).toBe(true);
    }
  });
});

describe("auditSession", () => {
  let tempDir: string;
  let store: SessionStore;
  let presets: PresetStore;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "rbx-perf-audit-"));
    store = new SessionStore(tempDir);
    presets = new PresetStore(tempDir);
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("classifies a GPU-bound session and flags failing budgets + scope warnings", async () => {
    await store.createSession({
      schemaVersion: SCHEMA_VERSION,
      sessionId: "s-gpu",
      startedAt: "2026-12-27T12:00:00.000Z",
      endedAt: "2026-12-27T12:01:00.000Z",
      adapter: "android-usb",
      mode: "zero-code",
      device: { id: "D1", manufacturer: "samsung", model: "SM-A336E", androidVersion: "16", ramMb: 7399, refreshRateHz: 90, soc: "s5e8825" },
      frameSource: "surfaceflinger-latency",
      videoEnabled: false,
      estimatedVideoOffsetMs: null,
      tags: ["lobby"],
      flags: { graphics: "5" },
      note: null,
      config: { hitchMs: 45, relativeSpike: 2, cooldownMs: 4000, captureFrames: 60 },
      parser: { name: "libmp", version: "1.1" },
    });
    await store.writeSummary("s-gpu", {
      schemaVersion: SCHEMA_VERSION,
      sessionId: "s-gpu",
      durationSec: 60,
      fps: { avg: 37, p50: 38, p10: 29, low1Pct: 24 },
      frameMs: { avg: 27, p90: 34, max: 41.11 },
      jank: { jankCount: 2, bigJankCount: 0, hitchesCaptured: 1, hitchesSuppressedCooldown: 0 },
      profilerTotals: { avgGpuMs: 21.5, avgCpuWaitsForGpuMs: 8.2, likelyBound: "gpu" },
      thermal: { startTempC: 29.4, endTempC: 31.2, deltaTempC: 1.8, throttlingSuspected: false },
      warnings: [],
      topClusters: [],
    });
    await store.writeHitches("s-gpu", {
      schemaVersion: SCHEMA_VERSION,
      sessionId: "s-gpu",
      hitches: [
        {
          hitchId: "hitch_0001",
          tMs: 1000,
          capturedAt: "2026-12-27T12:00:01.000Z",
          trigger: "manual",
          triggerFrameMs: 41.11,
          dumpPath: "captures/hitch_0001.html",
          clipPath: null,
          fetchDurationMs: 2000,
          framesRequested: 60,
          parserUsed: "libmp",
          peakFrame: {
            frameIndex: 1,
            totalMs: 41.11,
            gpuMs: 21.5,
            cpuWaitsForGpuMs: 8.2,
            topScopes: [
              { name: "queuePresent", inclusiveMs: 24.91, selfMs: 24.91 },
              { name: "lightingUpdateChunkLocal", inclusiveMs: 6.37, selfMs: 6.37 },
            ],
            labels: [],
          },
          signature: "CPU:queuePresent",
        },
      ],
      clusters: [],
    });

    const lowEnd = await presets.getPreset("low-end-mobile");
    const reportLow = await auditSession(store, "s-gpu", lowEnd);
    expect(reportLow.bottleneck).toBe("gpu-bound");
    expect(reportLow.verdict).toBe("WARN"); // lightingUpdateChunkLocal 6.37 > 5 ms
    expect(reportLow.topScopes[0]?.knowledge.category).toBe("GPU / Present");

    const midRange = await presets.getPreset("mid-range-60fps");
    const reportMid = await auditSession(store, "s-gpu", midRange);
    expect(reportMid.verdict).toBe("FAIL");
    expect(reportMid.exitCode).toBe(1);
  });

  it("classifies thermal-throttled sessions at >= 42C", async () => {
    await store.createSession({
      schemaVersion: SCHEMA_VERSION,
      sessionId: "s-hot",
      startedAt: "2026-12-27T12:00:00.000Z",
      endedAt: "2026-12-27T12:05:00.000Z",
      adapter: "android-usb",
      mode: "zero-code",
      device: { id: "D1", manufacturer: "samsung", model: "SM-A336E", androidVersion: "16", ramMb: 7399, refreshRateHz: 90, soc: "s5e8825" },
      frameSource: "surfaceflinger-latency",
      videoEnabled: false,
      estimatedVideoOffsetMs: null,
      tags: [],
      flags: {},
      note: null,
      config: { hitchMs: 45, relativeSpike: 2, cooldownMs: 4000, captureFrames: 60 },
      parser: { name: "libmp", version: "1.1" },
    });
    await store.writeSummary("s-hot", {
      schemaVersion: SCHEMA_VERSION,
      sessionId: "s-hot",
      durationSec: 300,
      fps: { avg: 28, p50: 29, p10: 20, low1Pct: 16 },
      frameMs: { avg: 35, p90: 45, max: 80 },
      jank: { jankCount: 15, bigJankCount: 2, hitchesCaptured: 3, hitchesSuppressedCooldown: 0 },
      profilerTotals: { avgGpuMs: 24, avgCpuWaitsForGpuMs: 4, likelyBound: "gpu" },
      thermal: { startTempC: 32, endTempC: 43.5, deltaTempC: 11.5, throttlingSuspected: true },
      warnings: [],
      topClusters: [],
    });

    const report = await auditSession(store, "s-hot", await presets.getPreset("low-end-mobile"));
    expect(report.bottleneck).toBe("thermal-throttled");
    expect(report.verdict).toBe("FAIL");
  });
});
