import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DeviceAdapter } from "../src/adapters/device-adapter.js";
import { SessionStore } from "../src/core/session-store.js";
import type {
  DeviceInfo,
  DumpPayload,
  FrameSample,
  ThermalSample,
} from "../src/core/types.js";
import { startWatchSession } from "../src/core/watch-service.js";
import { ParserRegistry } from "../src/parsers/dump-parser.js";
import { HtmlInspectorParser } from "../src/parsers/html-inspector-parser.js";

function createFakeAdapter(frames: Array<FrameSample | null>): DeviceAdapter & {
  dumpCalls: number;
} {
  let frameIdx = 0;
  let dumpCalls = 0;
  const device: DeviceInfo = {
    id: "FAKE123",
    state: "device",
    manufacturer: "samsung",
    model: "SM-A336E",
    androidVersion: "16",
    ramMb: 7399,
    refreshRateHz: 90,
    soc: "s5e8825",
  };

  return {
    kind: "android-usb",
    get dumpCalls() {
      return dumpCalls;
    },
    async listDevices() {
      return [device];
    },
    async runDoctorChecks() {
      return [];
    },
    async connect() {
      return device;
    },
    async disconnect() {},
    async sampleFrameStats() {
      const next = frames[frameIdx] ?? null;
      frameIdx += 1;
      return next;
    },
    async sampleThermals(): Promise<ThermalSample> {
      return {
        tMs: 0,
        batteryTempC: 30.5,
        batteryPct: 80,
        charging: true,
        cpuFreqMhz: [2000],
      };
    },
    async fetchMicroProfilerDump(frameCount: number): Promise<DumpPayload> {
      dumpCalls += 1;
      const html = `<!doctype html><html><body><script id="rbx-perf-frames" type="application/json">${JSON.stringify({
        frames: [
          {
            frameIndex: 1,
            totalMs: 68.4,
            gpuMs: 24.0,
            cpuWaitsForGpuMs: 5.0,
            topScopes: [{ name: "ShadowMapSystem::updatePerform", inclusiveMs: 12.1, selfMs: 11.4 }],
            labels: ["PERF:Lobby"],
          },
        ],
      })}</script></body></html>`;
      return {
        html,
        byteLength: Buffer.byteLength(html, "utf8"),
        fetchDurationMs: 120,
        framesRequested: frameCount,
        fetchedAt: new Date().toISOString(),
      };
    },
  };
}

describe("watchSession", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "rbx-perf-watch-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("auto-captures hitches, enforces cooldown, clusters signatures, and writes summary", async () => {
    const adapter = createFakeAdapter([
      { tMs: 100, fps: 42, frameMsAvg: 23.8, frameMsMax: 28, jank: 0, bigJank: 0, source: "surfaceflinger-latency" },
      { tMs: 200, fps: 30, frameMsAvg: 33.3, frameMsMax: 68.4, jank: 1, bigJank: 0, source: "surfaceflinger-latency" },
      { tMs: 300, fps: 28, frameMsAvg: 35.0, frameMsMax: 72.0, jank: 1, bigJank: 0, source: "surfaceflinger-latency" },
    ]);
    const store = new SessionStore(tempDir);
    const parsers = new ParserRegistry([new HtmlInspectorParser()]);

    const controller = startWatchSession(adapter, store, parsers, {
      durationSec: 0.25,
      framePollMs: 40,
      thermalPollMs: 100,
      hitchMs: 45,
      cooldownMs: 5000,
      frames: 60,
      video: false,
      tags: ["lobby"],
    });

    const sessionId = await controller.sessionId;
    const summary = await controller.done;

    expect(adapter.dumpCalls).toBe(1);
    expect(summary.jank.hitchesCaptured).toBe(1);
    expect(summary.jank.hitchesSuppressedCooldown).toBe(1);
    expect(summary.thermal.startTempC).toBe(30.5);
    expect(summary.topClusters[0]?.signature).toBe("CPU:ShadowMapSystem::updatePerform");

    const hitches = await store.readHitches(sessionId);
    expect(hitches?.hitches).toHaveLength(1);
    expect(hitches?.clusters).toHaveLength(1);

    const timeline = await store.readTimeline(sessionId);
    expect(timeline.some((e) => e.type === "frame")).toBe(true);
    expect(timeline.some((e) => e.type === "thermal")).toBe(true);
    expect(timeline.some((e) => e.type === "capture")).toBe(true);
    expect(timeline.some((e) => e.type === "warning" && e.code === "SUPPRESSED_HITCH_COOLDOWN")).toBe(true);
  });
});
