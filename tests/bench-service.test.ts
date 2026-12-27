import { describe, expect, it } from "vitest";
import type { DeviceAdapter } from "../src/adapters/device-adapter.js";
import { runBenchmarkSandwich } from "../src/core/bench-service.js";
import type { DeviceInfo, FrameSample, ThermalSample } from "../src/core/types.js";

function makeBenchAdapter(
  fpsSequence: number[],
  tempSequence: number[],
): DeviceAdapter {
  let fpsIdx = 0;
  let tempIdx = 0;
  const device: DeviceInfo = {
    id: "DEV",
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
    async listDevices() { return [device]; },
    async runDoctorChecks() { return []; },
    async connect() { return device; },
    async disconnect() {},
    async sampleFrameStats(): Promise<FrameSample> {
      const fps = fpsSequence[Math.min(fpsIdx, fpsSequence.length - 1)] ?? 40;
      fpsIdx += 1;
      return {
        tMs: fpsIdx * 50,
        fps,
        frameMsAvg: Number((1000 / fps).toFixed(2)),
        frameMsMax: Number((1000 / fps).toFixed(2)),
        jank: 0,
        bigJank: 0,
        source: "surfaceflinger-latency",
      };
    },
    async sampleThermals(): Promise<ThermalSample> {
      const temp = tempSequence[Math.min(tempIdx, tempSequence.length - 1)] ?? 30;
      tempIdx += 1;
      return { tMs: tempIdx * 50, batteryTempC: temp, batteryPct: 80, charging: true, cpuFreqMhz: [] };
    },
    async fetchMicroProfilerDump() { throw new Error("unused"); },
  };
}

describe("runBenchmarkSandwich", () => {
  it("reports IMPROVED when test gain exceeds noise floor and baseline is stable", async () => {
    const adapter = makeBenchAdapter([36, 36, 48, 48, 37, 37], [30, 30, 30.2, 30.3, 30.5, 30.6]);
    const report = await runBenchmarkSandwich(adapter, {
      label: "shadows-off",
      windowSec: 0.06,
      pollMs: 30,
      minFpsDelta: 3,
    });
    expect(report.verdict).toBe("IMPROVED");
    expect(report.testGainFps).toBeGreaterThan(5);
  });

  it("reports INCONCLUSIVE_THERMAL when end baseline drifts >10% below start", async () => {
    const adapter = makeBenchAdapter([45, 45, 46, 46, 32, 32], [30, 31, 32, 33, 36, 39]);
    const report = await runBenchmarkSandwich(adapter, {
      label: "hot-run",
      windowSec: 0.06,
      pollMs: 30,
    });
    expect(report.verdict).toBe("INCONCLUSIVE_THERMAL");
    expect(report.baselineDriftPct).toBeGreaterThan(10);
  });

  it("reports NO_CHANGE when test delta stays inside noise floor", async () => {
    const adapter = makeBenchAdapter([40, 40, 41, 41, 39, 39], [30, 30, 30, 30, 30.5, 30.5]);
    const report = await runBenchmarkSandwich(adapter, {
      label: "noop",
      windowSec: 0.06,
      pollMs: 30,
      minFpsDelta: 3,
    });
    expect(report.verdict).toBe("NO_CHANGE");
  });
});
