import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { analyzeSession } from "../src/core/analyze-service.js";
import { diffSessions } from "../src/core/diff-engine.js";
import { SessionStore } from "../src/core/session-store.js";
import { SCHEMA_VERSION, type SessionMeta, type SessionSummary } from "../src/core/types.js";
import { ParserRegistry } from "../src/parsers/dump-parser.js";
import { HtmlInspectorParser } from "../src/parsers/html-inspector-parser.js";

function makeMeta(id: string, model = "SM-A336E", graphics = "5", graphicsMode = "manual"): SessionMeta {
  return {
    schemaVersion: SCHEMA_VERSION,
    sessionId: id,
    startedAt: "2026-12-27T12:00:00.000Z",
    endedAt: "2026-12-27T12:01:00.000Z",
    adapter: "android-usb",
    mode: "zero-code",
    device: { id: "DEV1", manufacturer: "samsung", model, androidVersion: "16", ramMb: 7399, refreshRateHz: 90, soc: "s5e8825" },
    frameSource: "surfaceflinger-latency",
    videoEnabled: false,
    estimatedVideoOffsetMs: null,
    tags: ["battle"],
    flags: { graphics, graphicsMode },
    note: null,
    config: { hitchMs: 45, relativeSpike: 2.0, cooldownMs: 4000, captureFrames: 60 },
    parser: { name: "libmp", version: "1.1" },
  };
}

function makeSummary(
  id: string,
  opts: { fpsAvg: number; low1Pct: number; gpuMs: number; startTemp: number; endTemp: number; hitches?: number },
): SessionSummary {
  return {
    schemaVersion: SCHEMA_VERSION,
    sessionId: id,
    durationSec: 60,
    fps: { avg: opts.fpsAvg, p50: opts.fpsAvg, p10: opts.low1Pct, low1Pct: opts.low1Pct },
    frameMs: { avg: Number((1000 / opts.fpsAvg).toFixed(2)), p90: 30, max: 60 },
    jank: { jankCount: 5, bigJankCount: 0, hitchesCaptured: opts.hitches ?? 2, hitchesSuppressedCooldown: 0 },
    profilerTotals: { avgGpuMs: opts.gpuMs, avgCpuWaitsForGpuMs: 2.5, likelyBound: "gpu" },
    thermal: {
      startTempC: opts.startTemp,
      endTempC: opts.endTemp,
      deltaTempC: Number((opts.endTemp - opts.startTemp).toFixed(1)),
      throttlingSuspected: opts.endTemp >= 42,
    },
    warnings: [],
    topClusters: [],
  };
}

describe("analyzeSession and diffSessions", () => {
  let tempDir: string;
  let store: SessionStore;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "rbx-perf-diff-"));
    store = new SessionStore(tempDir);
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("reparses captures and aggregates scopes in analyzeSession", async () => {
    await store.createSession(makeMeta("s1"));
    const html = `<!doctype html><html><body><script id="rbx-perf-frames" type="application/json">${JSON.stringify({
      frames: [
        {
          frameIndex: 0,
          totalMs: 42,
          gpuMs: 22,
          cpuWaitsForGpuMs: 4,
          topScopes: [{ name: "lightingUpdateChunkLocal", inclusiveMs: 6.4, selfMs: 6.1 }],
          labels: [],
        },
      ],
    })}</script></body></html>`;
    const dumpPath = await store.saveCaptureHtml("s1", "hitch_0001", html);
    await store.writeHitches("s1", {
      schemaVersion: SCHEMA_VERSION,
      sessionId: "s1",
      hitches: [
        {
          hitchId: "hitch_0001",
          tMs: 1000,
          capturedAt: "2026-12-27T12:00:01.000Z",
          trigger: "manual",
          triggerFrameMs: null,
          dumpPath,
          clipPath: null,
          fetchDurationMs: 200,
          framesRequested: 60,
          parserUsed: "old",
          peakFrame: null,
          signature: null,
        },
      ],
      clusters: [],
    });

    const report = await analyzeSession(store, new ParserRegistry([new HtmlInspectorParser()]), "s1", {
      reparse: true,
    });
    expect(report.reparsed).toBe(true);
    expect(report.clusters[0]?.signature).toBe("CPU:lightingUpdateChunkLocal");
    expect(report.topScopes[0]?.name).toBe("lightingUpdateChunkLocal");
    expect(report.findings.some((f) => f.includes("lightingUpdateChunkLocal"))).toBe(true);
  });

  it("returns IMPROVED when FPS rises and GPU drops within thermal tolerance", async () => {
    await store.createSession(makeMeta("base"));
    await store.writeSummary("base", makeSummary("base", { fpsAvg: 37, low1Pct: 20, gpuMs: 22.5, startTemp: 30, endTemp: 32 }));
    await store.createSession(makeMeta("cand"));
    await store.writeSummary("cand", makeSummary("cand", { fpsAvg: 45, low1Pct: 29, gpuMs: 18.0, startTemp: 30.5, endTemp: 32.5 }));

    const diff = await diffSessions(store, "base", "cand");
    expect(diff.verdict).toBe("IMPROVED");
    expect(diff.deltas.fpsAvg).toBe(8);
    expect(diff.deltas.gpuMsAvg).toBe(-4.5);
  });

  it("returns REGRESSED when FPS drops beyond noise floor", async () => {
    await store.createSession(makeMeta("base"));
    await store.writeSummary("base", makeSummary("base", { fpsAvg: 45, low1Pct: 30, gpuMs: 18, startTemp: 30, endTemp: 32 }));
    await store.createSession(makeMeta("cand"));
    await store.writeSummary("cand", makeSummary("cand", { fpsAvg: 36, low1Pct: 21, gpuMs: 23, startTemp: 30, endTemp: 32 }));

    const diff = await diffSessions(store, "base", "cand");
    expect(diff.verdict).toBe("REGRESSED");
  });

  it("returns NO_CHANGE when deltas stay inside noise floor", async () => {
    await store.createSession(makeMeta("base"));
    await store.writeSummary("base", makeSummary("base", { fpsAvg: 40, low1Pct: 25, gpuMs: 20, startTemp: 30, endTemp: 32 }));
    await store.createSession(makeMeta("cand"));
    await store.writeSummary("cand", makeSummary("cand", { fpsAvg: 41, low1Pct: 25.5, gpuMs: 19.8, startTemp: 30.5, endTemp: 32.2 }));

    const diff = await diffSessions(store, "base", "cand");
    expect(diff.verdict).toBe("NO_CHANGE");
  });

  it("returns INCONCLUSIVE_THERMAL when temperature delta exceeds threshold", async () => {
    await store.createSession(makeMeta("base"));
    await store.writeSummary("base", makeSummary("base", { fpsAvg: 40, low1Pct: 25, gpuMs: 20, startTemp: 29, endTemp: 31 }));
    await store.createSession(makeMeta("cand"));
    await store.writeSummary("cand", makeSummary("cand", { fpsAvg: 32, low1Pct: 18, gpuMs: 25, startTemp: 35, endTemp: 41 }));

    const diff = await diffSessions(store, "base", "cand");
    expect(diff.verdict).toBe("INCONCLUSIVE_THERMAL");
    expect(diff.comparability.thermalDriftExceeded).toBe(true);
  });

  it("returns INCONCLUSIVE_MISMATCH on different graphics flag or auto mode", async () => {
    await store.createSession(makeMeta("base", "SM-A336E", "5", "manual"));
    await store.writeSummary("base", makeSummary("base", { fpsAvg: 40, low1Pct: 25, gpuMs: 20, startTemp: 30, endTemp: 32 }));
    await store.createSession(makeMeta("cand", "SM-A336E", "8", "manual"));
    await store.writeSummary("cand", makeSummary("cand", { fpsAvg: 30, low1Pct: 18, gpuMs: 26, startTemp: 30, endTemp: 32 }));

    const diff = await diffSessions(store, "base", "cand");
    expect(diff.verdict).toBe("INCONCLUSIVE_MISMATCH");
    expect(diff.comparability.graphicsFlagMatch).toBe(false);
  });
});
